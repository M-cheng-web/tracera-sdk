package io.tracera.protocol

import java.net.IDN

/** An absolute HTTP(S) URL split without rewriting its path. */
data class HttpUrlParts(
    val scheme: String,
    val host: String,
    val port: Int?,
    val path: String,
    val hasUserInfo: Boolean,
    val hasQuery: Boolean,
    val hasFragment: Boolean,
) {
    /** The URL without credentials, query or fragment. */
    override fun toString(): String = "$scheme://$host${port?.let { ":$it" } ?: ""}$path"
}

/**
 * Accepts what browsers and the collector accept. `java.net.URI` rejects underscores in
 * host names and characters such as `|` in paths, and decodes `%2F` when it rebuilds a URL.
 */
object HttpUrls {
    private val pattern = Regex("^(https?)://([^/?#\\\\]*)([^?#]*)(\\?[^#]*)?(#.*)?$", setOf(RegexOption.IGNORE_CASE, RegexOption.DOT_MATCHES_ALL))
    private const val FORBIDDEN_HOST = " \"#%/:<>?@[\\]^`{|}"
    private const val ENCODED_PATH = " \"<>`{}"

    @JvmStatic
    fun parse(value: String): HttpUrlParts? {
        if (value != value.trim() || value.any { it.code < 0x20 || it.code == 0x7f }) return null
        val match = pattern.matchEntire(value) ?: return null
        val scheme = match.groupValues[1].lowercase()
        val authority = match.groupValues[2]
        val hostAndPort = authority.substringAfterLast('@')
        val portSeparator = if (hostAndPort.startsWith('[')) hostAndPort.indexOf("]:").let { if (it < 0) -1 else it + 1 } else hostAndPort.indexOf(':')
        val rawHost = if (portSeparator < 0) hostAndPort else hostAndPort.substring(0, portSeparator)
        val rawPort = if (portSeparator < 0) "" else hostAndPort.substring(portSeparator + 1)
        val host = parseHost(rawHost) ?: return null
        if (rawPort.length > 5 || rawPort.any { it !in '0'..'9' }) return null
        val port = rawPort.toIntOrNull()?.takeIf { it != if (scheme == "https") 443 else 80 }
        if (port != null && port > 65_535) return null
        return HttpUrlParts(
            scheme = scheme,
            host = host,
            port = port,
            path = encodePath(match.groupValues[3].replace('\\', '/').ifEmpty { "/" }),
            hasUserInfo = '@' in authority,
            hasQuery = match.groups[4] != null,
            hasFragment = match.groups[5] != null,
        )
    }

    private fun parseHost(value: String): String? {
        if (value.startsWith('[')) {
            return value.lowercase().takeIf { it.length > 4 && it.endsWith(']') && it.substring(1, it.length - 1).all { c -> c in "0123456789abcdef:." } }
        }
        if (value.isEmpty() || value.any { it in FORBIDDEN_HOST }) return null
        if (value.all { it.code < 0x80 }) return value.lowercase()
        return runCatching { IDN.toASCII(value, IDN.ALLOW_UNASSIGNED).lowercase() }.getOrNull()?.takeIf(String::isNotEmpty)
    }

    private fun encodePath(value: String): String {
        if (value.all { it.code in 0x21..0x7e && it !in ENCODED_PATH }) return value
        val output = StringBuilder(value.length + 16)
        value.toByteArray(Charsets.UTF_8).forEach { byte ->
            val code = byte.toInt() and 0xff
            if (code in 0x21..0x7e && code.toChar() !in ENCODED_PATH) output.append(code.toChar())
            else output.append('%').append("%02X".format(code))
        }
        return output.toString()
    }
}
