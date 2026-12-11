package com.wasmdroid.companion

import org.java_websocket.WebSocket
import org.java_websocket.handshake.ClientHandshake
import org.java_websocket.server.WebSocketServer
import java.io.IOException
import java.io.OutputStream
import java.net.ConnectException
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.Socket
import java.net.SocketTimeoutException
import java.net.UnknownHostException
import java.nio.ByteBuffer
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.ConcurrentLinkedQueue
import java.util.concurrent.CountDownLatch
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean

/** A loopback-only Wisp v1 server. No authentication or Origin is required for local use. */
class WispServer(
	port: Int = DEFAULT_PORT,
	private val allowLoopbackForTests: Boolean = false,
) : WebSocketServer(InetSocketAddress(LOOPBACK, port)) {
	companion object {
		const val LOOPBACK = "127.0.0.1"
		const val DEFAULT_PORT = 8765
	}

	val bindAddress: InetSocketAddress = InetSocketAddress(LOOPBACK, port)
	val ready = CountDownLatch(1)
	private val stopped = AtomicBoolean(false)
	private val io: ExecutorService = Executors.newCachedThreadPool()
	private val clients = ConcurrentHashMap<WebSocket, ConcurrentHashMap<Int, Stream>>()

	private inner class Stream {
		var socket: Socket? = null
		var output: OutputStream? = null
		val pending = ConcurrentLinkedQueue<ByteArray>()
		@Volatile var closed = false
	}

	override fun onOpen(conn: WebSocket, handshake: ClientHandshake) {
		val path = handshake.resourceDescriptor.substringBefore('?')
		if (path != "/" && path != "/wisp/") {
			conn.close(1008, "Wisp endpoint is / or /wisp/")
			return
		}
		clients[conn] = ConcurrentHashMap()
		// The client completes its handshake only after this stream-0 CONTINUE.
		send(conn, WispProtocol.continueFrame(0))
	}

	override fun onMessage(conn: WebSocket, message: String?) = Unit // Wisp uses binary frames only.

	override fun onMessage(conn: WebSocket, message: ByteBuffer) {
		val bytes = ByteArray(message.remaining())
		message.get(bytes)
		if (bytes.size < 5) return
		val id = WispProtocol.streamId(bytes)
		when (WispProtocol.type(bytes)) {
			WispProtocol.CONNECT -> connect(conn, id, bytes)
			WispProtocol.DATA -> data(conn, id, WispProtocol.payload(bytes))
			WispProtocol.CLOSE -> closeStream(conn, id, notify = false)
			WispProtocol.CONTINUE -> Unit // Credits travel server -> client in Wisp v1.
			else -> closeStream(conn, id, WispProtocol.CLOSE_INVALID)
		}
	}

	private fun connect(conn: WebSocket, id: Int, packet: ByteArray) {
		if (id == 0 || clients[conn]?.containsKey(id) == true) {
			closeStream(conn, id, WispProtocol.CLOSE_INVALID)
			return
		}
		val request = try {
			WispProtocol.parseConnect(packet)
		} catch (_: IllegalArgumentException) {
			closeStream(conn, id, WispProtocol.CLOSE_INVALID)
			return
		}
		if (request.streamType == WispProtocol.STREAM_UDP) {
			closeStream(conn, id, WispProtocol.CLOSE_BLOCKED)
			return
		}
		if (request.streamType != WispProtocol.STREAM_TCP) {
			closeStream(conn, id, WispProtocol.CLOSE_INVALID)
			return
		}
		val stream = Stream()
		clients[conn]?.putIfAbsent(id, stream)?.let {
			closeStream(conn, id, WispProtocol.CLOSE_INVALID)
			return
		}
		io.execute {
			var socket: Socket? = null
			try {
				val address = InetSocketAddress(request.host, request.port)
				val resolved = address.address ?: throw UnknownHostException(request.host)
				if (!allowLoopbackForTests && !isPublic(resolved)) throw BlockedAddress()
				socket = Socket().apply {
					tcpNoDelay = true
					keepAlive = true
					connect(address, 10_000)
				}
				val current = clients[conn]?.get(id)
				if (current == null || current.closed || stopped.get()) {
					socket.close()
					return@execute
				}
				current.socket = socket
				current.output = socket.getOutputStream()
				// Reset the absolute client-side packet window after CONNECT and each DATA packet.
				send(conn, WispProtocol.continueFrame(id))
				while (true) {
					val next = current.pending.poll() ?: break
					write(conn, id, current, next)
				}
				io.execute { readLoop(conn, id, current) }
			} catch (e: Exception) {
				socket?.close()
				closeStream(conn, id, when (e) {
					is UnknownHostException -> WispProtocol.CLOSE_UNREACHABLE
					is ConnectException -> WispProtocol.CLOSE_REFUSED
					is SocketTimeoutException -> WispProtocol.CLOSE_TIMEOUT
					is BlockedAddress -> WispProtocol.CLOSE_BLOCKED
					else -> WispProtocol.CLOSE_NETWORK
				})
			}
		}
	}

	private fun isPublic(address: InetAddress): Boolean {
		if (address.isAnyLocalAddress || address.isLoopbackAddress || address.isLinkLocalAddress ||
			address.isSiteLocalAddress || address.isMulticastAddress) return false
		// Android does not expose Java's isUniqueLocalAddress(): reject IPv6 fc00::/7 explicitly.
		return address.address.size != 16 || (address.address[0].toInt() and 0xfe) != 0xfc
	}

	private inner class BlockedAddress : IOException("only public TCP destinations are allowed")

	private fun data(conn: WebSocket, id: Int, payload: ByteArray) {
		val stream = clients[conn]?.get(id) ?: return
		if (stream.closed) return
		val output = stream.output
		if (output == null) stream.pending.add(payload) else write(conn, id, stream, payload)
		// CONTINUE carries an absolute packet count, so this keeps the sender moving.
		send(conn, WispProtocol.continueFrame(id))
	}

	private fun write(conn: WebSocket, id: Int, stream: Stream, payload: ByteArray) {
		try {
			synchronized(stream) {
				stream.output?.write(payload)
				stream.output?.flush()
			}
		} catch (_: Exception) {
			closeStream(conn, id, WispProtocol.CLOSE_NETWORK)
		}
	}

	private fun readLoop(conn: WebSocket, id: Int, stream: Stream) {
		val buffer = ByteArray(16 * 1024)
		try {
			val input = stream.socket!!.getInputStream()
			while (!stream.closed && !stopped.get()) {
				val count = input.read(buffer)
				if (count < 0) {
					closeStream(conn, id, WispProtocol.CLOSE_CLEAN)
					return
				}
				if (count > 0) send(conn, WispProtocol.packet(WispProtocol.DATA, id, buffer.copyOf(count)))
			}
		} catch (_: Exception) {
			if (!stream.closed && !stopped.get()) closeStream(conn, id, WispProtocol.CLOSE_NETWORK)
		}
	}

	private fun send(conn: WebSocket, packet: ByteArray) {
		if (!conn.isOpen) return
		synchronized(conn) { conn.send(packet) }
	}

	private fun closeStream(conn: WebSocket, id: Int, reason: Int = WispProtocol.CLOSE_CLEAN, notify: Boolean = true) {
		val stream = clients[conn]?.remove(id)
		stream?.closed = true
		runCatching { stream?.socket?.close() }
		// UDP and malformed CONNECT packets are rejected before a Stream exists.
		if (notify) send(conn, WispProtocol.closeFrame(id, reason))
	}

	private fun closeAll(conn: WebSocket) {
		val streams = clients.remove(conn) ?: return
		streams.forEach { (_, stream) ->
			stream.closed = true
			runCatching { stream.socket?.close() }
		}
	}

	override fun onClose(conn: WebSocket, code: Int, reason: String, remote: Boolean) = closeAll(conn)

	override fun onError(conn: WebSocket?, ex: Exception) = Unit

	override fun onStart() {
		ready.countDown()
	}

	fun shutdown() {
		if (!stopped.compareAndSet(false, true)) return
		try {
			super.stop()
		} finally {
			clients.keys.toList().forEach(::closeAll)
			io.shutdownNow()
		}
	}
}
