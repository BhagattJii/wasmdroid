package com.wasmdroid.companion

/** Wisp v1: [type u8][stream id u32 LE][payload]. All multibyte values are little-endian. */
object WispProtocol {
	const val CONNECT = 0x01
	const val DATA = 0x02
	const val CONTINUE = 0x03
	const val CLOSE = 0x04

	const val STREAM_TCP = 0x01
	const val STREAM_UDP = 0x02

	const val CLOSE_UNSPECIFIED = 0x01
	const val CLOSE_CLEAN = 0x02
	const val CLOSE_NETWORK = 0x03
	const val CLOSE_INVALID = 0x41
	const val CLOSE_UNREACHABLE = 0x42
	const val CLOSE_TIMEOUT = 0x43
	const val CLOSE_REFUSED = 0x44
	const val CLOSE_TRANSFER_TIMEOUT = 0x47
	const val CLOSE_BLOCKED = 0x48

	const val CREDIT_PACKETS = 128

	fun packet(type: Int, streamId: Int, payload: ByteArray = ByteArray(0)): ByteArray {
		require(streamId >= 0) { "stream id must be non-negative" }
		val out = ByteArray(5 + payload.size)
		out[0] = type.toByte()
		putU32(out, 1, streamId)
		payload.copyInto(out, 5)
		return out
	}

	fun type(packet: ByteArray): Int = packet[0].toInt() and 0xff
	fun streamId(packet: ByteArray): Int = u32(packet, 1).toInt()
	fun payload(packet: ByteArray): ByteArray = packet.copyOfRange(5, packet.size)

	fun continueFrame(streamId: Int, credit: Int = CREDIT_PACKETS): ByteArray {
		val payload = ByteArray(4)
		putU32(payload, 0, credit)
		return packet(CONTINUE, streamId, payload)
	}

	fun closeFrame(streamId: Int, reason: Int = CLOSE_CLEAN): ByteArray =
		packet(CLOSE, streamId, byteArrayOf(reason.toByte()))

	fun connectFrame(streamId: Int, streamType: Int, host: String, port: Int): ByteArray {
		require(streamType == STREAM_TCP || streamType == STREAM_UDP) { "unknown stream type" }
		require(port in 1..65535) { "invalid port" }
		val name = host.toByteArray(Charsets.UTF_8)
		val payload = ByteArray(3 + name.size)
		payload[0] = streamType.toByte()
		putU16(payload, 1, port)
		name.copyInto(payload, 3)
		return packet(CONNECT, streamId, payload)
	}

	data class Connect(val streamType: Int, val port: Int, val host: String)

	fun parseConnect(packet: ByteArray): Connect {
		require(type(packet) == CONNECT && packet.size >= 8) { "invalid CONNECT" }
		val streamType = packet[5].toInt() and 0xff
		val port = u16(packet, 6)
		val host = String(packet, 8, packet.size - 8, Charsets.UTF_8)
		require(host.isNotEmpty()) { "empty hostname" }
		return Connect(streamType, port, host)
	}

	fun u16(bytes: ByteArray, offset: Int): Int =
		(bytes[offset].toInt() and 0xff) or ((bytes[offset + 1].toInt() and 0xff) shl 8)

	fun u32(bytes: ByteArray, offset: Int): Long =
		(bytes[offset].toLong() and 0xff) or
			((bytes[offset + 1].toLong() and 0xff) shl 8) or
			((bytes[offset + 2].toLong() and 0xff) shl 16) or
			((bytes[offset + 3].toLong() and 0xff) shl 24)

	fun putU16(bytes: ByteArray, offset: Int, value: Int) {
		bytes[offset] = value.toByte()
		bytes[offset + 1] = (value ushr 8).toByte()
	}

	fun putU32(bytes: ByteArray, offset: Int, value: Int) {
		bytes[offset] = value.toByte()
		bytes[offset + 1] = (value ushr 8).toByte()
		bytes[offset + 2] = (value ushr 16).toByte()
		bytes[offset + 3] = (value ushr 24).toByte()
	}
}
