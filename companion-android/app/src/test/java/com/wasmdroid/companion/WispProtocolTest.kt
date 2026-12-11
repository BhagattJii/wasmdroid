package com.wasmdroid.companion

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.DataInputStream
import java.net.HttpClient
import java.net.InetAddress
import java.net.ServerSocket
import java.net.URI
import java.net.http.WebSocket
import java.nio.ByteBuffer
import java.util.concurrent.CompletionStage
import java.util.concurrent.Executors
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit

class WispProtocolTest {
	@Test
	fun packetEncodingAndDecoding() {
		val connect = WispProtocol.connectFrame(7, WispProtocol.STREAM_TCP, "example.com", 443)
		assertEquals(WispProtocol.CONNECT, WispProtocol.type(connect))
		assertEquals(7, WispProtocol.streamId(connect))
		val parsed = WispProtocol.parseConnect(connect)
		assertEquals(WispProtocol.STREAM_TCP, parsed.streamType)
		assertEquals(443, parsed.port)
		assertEquals("example.com", parsed.host)

		val close = WispProtocol.closeFrame(7, WispProtocol.CLOSE_BLOCKED)
		assertEquals(WispProtocol.CLOSE, WispProtocol.type(close))
		assertArrayEquals(byteArrayOf(WispProtocol.CLOSE_BLOCKED.toByte()), WispProtocol.payload(close))
	}

	@Test
	fun initialContinueIsNineBytesWithLittleEndianCredit() {
		val frame = WispProtocol.continueFrame(0)
		assertEquals(9, frame.size)
		assertEquals(WispProtocol.CONTINUE, WispProtocol.type(frame))
		assertEquals(0, WispProtocol.streamId(frame))
		assertEquals(WispProtocol.CREDIT_PACKETS.toLong(), WispProtocol.u32(frame, 5))
		assertArrayEquals(byteArrayOf(128, 0, 0, 0), WispProtocol.payload(frame))
	}

	@Test(timeout = 20_000)
	fun rootAndWispPathsBothCompleteHandshake() {
		val (server, port) = startServer()
		try {
			for (path in listOf("/", "/wisp/")) {
				val (client, frames) = client("ws://127.0.0.1:$port$path")
				val first = next(frames, WispProtocol.CONTINUE, 0)
				assertEquals(WispProtocol.CREDIT_PACKETS.toLong(), WispProtocol.u32(first, 5))
				client.sendClose(WebSocket.NORMAL_CLOSURE, "done").join()
			}
		} finally {
			server.shutdown()
		}
	}

	@Test(timeout = 20_000)
	fun udpIsRejectedWithBlockedClose() {
		val (server, port) = startServer()
		try {
			val (client, frames) = client("ws://127.0.0.1:$port/wisp/")
			next(frames, WispProtocol.CONTINUE, 0)
			client.sendBinary(WispProtocol.connectFrame(9, WispProtocol.STREAM_UDP, "example.com", 53), true).join()
			val close = next(frames, WispProtocol.CLOSE, 9)
			assertArrayEquals(byteArrayOf(WispProtocol.CLOSE_BLOCKED.toByte()), WispProtocol.payload(close))
			client.sendClose(WebSocket.NORMAL_CLOSURE, "done").join()
		} finally {
			server.shutdown()
		}
	}

	@Test(timeout = 20_000)
	fun loopbackTcpEchoRelay() {
		val echo = ServerSocket(0, 1, InetAddress.getByName("127.0.0.1"))
		val echoPort = echo.localPort
		val echoExecutor = Executors.newSingleThreadExecutor()
		echoExecutor.submit {
			echo.accept().use { socket ->
				val input = DataInputStream(socket.getInputStream())
				val ping = ByteArray(4)
				input.readFully(ping)
				socket.getOutputStream().write(ping)
				socket.getOutputStream().flush()
			}
		}
		val (server, port) = startServer()
		try {
			val (client, frames) = client("ws://127.0.0.1:$port/wisp/")
			next(frames, WispProtocol.CONTINUE, 0)
			client.sendBinary(WispProtocol.connectFrame(1, WispProtocol.STREAM_TCP, "127.0.0.1", echoPort), true).join()
			next(frames, WispProtocol.CONTINUE, 1)
			client.sendBinary(WispProtocol.packet(WispProtocol.DATA, 1, "ping".toByteArray()), true).join()
			val echoed = next(frames, WispProtocol.DATA, 1)
			assertEquals("ping", String(WispProtocol.payload(echoed)))
			client.sendClose(WebSocket.NORMAL_CLOSURE, "done").join()
		} finally {
			server.shutdown()
			echo.close()
			echoExecutor.shutdownNow()
		}
	}

	private fun startServer(): Pair<WispServer, Int> {
		val port = ServerSocket(0).use { it.localPort }
		val server = WispServer(port, allowLoopbackForTests = true)
		server.start()
		assertTrue("server did not start", server.ready.await(5, TimeUnit.SECONDS))
		assertEquals("127.0.0.1", server.bindAddress.address.hostAddress)
		return server to port
	}

	private fun client(url: String): Pair<WebSocket, LinkedBlockingQueue<ByteBuffer>> {
		val frames = LinkedBlockingQueue<ByteBuffer>()
		val listener = object : WebSocket.Listener {
			override fun onOpen(webSocket: WebSocket) {
				webSocket.request(1)
			}

			override fun onBinary(webSocket: WebSocket, data: ByteBuffer, last: Boolean): CompletionStage<*>? {
				frames.add(data)
				webSocket.request(1)
				return null
			}
		}
		val client = HttpClient.newHttpClient().newWebSocketBuilder().buildAsync(URI.create(url), listener).join()
		return client to frames
	}

	private fun next(frames: LinkedBlockingQueue<ByteBuffer>, type: Int, streamId: Int): ByteArray {
		val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(8)
		while (true) {
			val remaining = deadline - System.nanoTime()
			if (remaining <= 0) throw AssertionError("timed out waiting for Wisp packet 0x${type.toString(16)} on stream $streamId")
			val frame = frames.poll(remaining, TimeUnit.NANOSECONDS)
				?: throw AssertionError("missing Wisp packet 0x${type.toString(16)} on stream $streamId")
			val bytes = ByteArray(frame.remaining())
			frame.get(bytes)
			if (WispProtocol.type(bytes) == type && WispProtocol.streamId(bytes) == streamId) return bytes
		}
	}
}
