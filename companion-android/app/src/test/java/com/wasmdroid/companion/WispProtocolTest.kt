package com.wasmdroid.companion

import org.java_websocket.client.WebSocketClient
import org.java_websocket.handshake.ServerHandshake
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.DataInputStream
import java.net.InetAddress
import java.net.ServerSocket
import java.net.URI
import java.nio.ByteBuffer
import java.util.concurrent.Executors
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit

private class TestClient(url: String) : WebSocketClient(URI.create(url)) {
	val frames = LinkedBlockingQueue<ByteArray>()

	override fun onOpen(handshake: ServerHandshake) = Unit
	override fun onMessage(message: String?) = Unit
	override fun onMessage(message: ByteBuffer) {
		val bytes = ByteArray(message.remaining())
		message.get(bytes)
		frames.add(bytes)
	}
	override fun onClose(code: Int, reason: String, remote: Boolean) = Unit
	override fun onError(ex: Exception) = Unit
}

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
		assertArrayEquals(byteArrayOf(128.toByte(), 0.toByte(), 0.toByte(), 0.toByte()), WispProtocol.payload(frame))
	}

	@Test(timeout = 20_000)
	fun rootAndWispPathsBothCompleteHandshake() {
		val (server, port) = startServer()
		try {
			for (path in listOf("/", "/wisp/")) {
				val client = client("ws://127.0.0.1:$port$path")
				val first = next(client.frames, WispProtocol.CONTINUE, 0)
				assertEquals(WispProtocol.CREDIT_PACKETS.toLong(), WispProtocol.u32(first, 5))
				client.closeBlocking()
			}
		} finally {
			server.shutdown()
		}
	}

	@Test(timeout = 20_000)
	fun udpIsRejectedWithBlockedClose() {
		val (server, port) = startServer()
		try {
			val client = client("ws://127.0.0.1:$port/wisp/")
			next(client.frames, WispProtocol.CONTINUE, 0)
			client.send(WispProtocol.connectFrame(9, WispProtocol.STREAM_UDP, "example.com", 53))
			val close = next(client.frames, WispProtocol.CLOSE, 9)
			assertArrayEquals(byteArrayOf(WispProtocol.CLOSE_BLOCKED.toByte()), WispProtocol.payload(close))
			client.closeBlocking()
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
			val client = client("ws://127.0.0.1:$port/wisp/")
			next(client.frames, WispProtocol.CONTINUE, 0)
			client.send(WispProtocol.connectFrame(1, WispProtocol.STREAM_TCP, "127.0.0.1", echoPort))
			next(client.frames, WispProtocol.CONTINUE, 1)
			client.send(WispProtocol.packet(WispProtocol.DATA, 1, "ping".toByteArray()))
			val echoed = next(client.frames, WispProtocol.DATA, 1)
			assertEquals("ping", String(WispProtocol.payload(echoed)))
			client.closeBlocking()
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

	private fun client(url: String): TestClient {
		val client = TestClient(url)
		check(client.connectBlocking()) { "could not connect to $url" }
		return client
	}

	private fun next(frames: LinkedBlockingQueue<ByteArray>, type: Int, streamId: Int): ByteArray {
		val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(8)
		while (true) {
			val remaining = deadline - System.nanoTime()
			if (remaining <= 0) throw AssertionError("timed out waiting for Wisp packet 0x${type.toString(16)} on stream $streamId")
			val bytes = frames.poll(remaining, TimeUnit.NANOSECONDS)
				?: throw AssertionError("missing Wisp packet 0x${type.toString(16)} on stream $streamId")
			if (WispProtocol.type(bytes) == type && WispProtocol.streamId(bytes) == streamId) return bytes
		}
	}
}
