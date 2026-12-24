package io.github.luiscriativo.alexandria

import android.content.Context
import android.os.Build
import android.system.Os
import android.util.Log
import java.io.File
import java.net.HttpURLConnection
import java.net.InetAddress
import java.net.ServerSocket
import java.net.URL
import java.security.SecureRandom

/**
 * O Node embutido (nodejs-mobile) com a parte principal do Alexandria (assets/nodejs-project/main.js).
 *
 * O Node só pode ser iniciado uma vez por processo: fica vivo enquanto o app estiver aberto e
 * serve, em 127.0.0.1:[port], as telas, as chamadas e as obras (que ele busca no Telegram).
 */
object NodeRuntime {
    private const val TAG = "Alexandria"

    /** A porta de sempre: o que as telas guardam no navegador interno (o tema escolhido) vale por endereço. */
    private const val USUAL_PORT = 48484

    @Volatile var port = 0
        private set
    @Volatile var token = ""
        private set
    @Volatile var failed: String? = null
        private set
    private var started = false

    init {
        System.loadLibrary("node")
        System.loadLibrary("native-lib")
    }

    private external fun startNodeWithArguments(arguments: Array<String>): Int

    val base: String get() = "http://127.0.0.1:$port"

    /** Endereço das telas: o código das chamadas vai no caminho. */
    val appUrl: String get() = "$base/$token/src/web/index.html"

    /** Sobe o Node (se ainda não subiu). Pode ser chamado de novo sem efeito. */
    @Synchronized
    fun start(context: Context, demoDir: String? = null, updateFeed: String? = null) {
        if (started) return
        started = true
        val app = context.applicationContext
        val project = copyProject(app)
        port = freePort()
        token = randomHex(24)
        val key = SecretKey.dataKey(app)
        Os.setenv("ALEXANDRIA_KEY", key.hex, true)
        Os.setenv("ALEXANDRIA_KEY_SECURE", if (key.secure) "1" else "0", true)
        val dataDir = File(app.filesDir, "data").apply { mkdirs() }
        val args = mutableListOf(
            "node",
            File(project, "main.js").absolutePath,
            "--data=${dataDir.absolutePath}",
            "--port=$port",
            "--token=$token",
            "--version=${BuildConfig.VERSION_NAME}",
            "--device=${deviceName(app)}",
        )
        if (BuildConfig.DEBUG && !demoDir.isNullOrBlank()) args += "--demo=$demoDir"
        // Só no APK de teste: um servidor local no lugar do GitHub, para testar a atualização
        if (BuildConfig.DEBUG && !updateFeed.isNullOrBlank()) args += "--update-feed=$updateFeed"
        Thread({
            try {
                val code = startNodeWithArguments(args.toTypedArray())
                failed = "A parte principal do Alexandria parou (código $code)."
                Log.e(TAG, failed!!)
            } catch (t: Throwable) {
                failed = "A parte principal do Alexandria não abriu: ${t.message}"
                Log.e(TAG, "Node falhou", t)
            }
        }, "alexandria-node").apply { isDaemon = true }.start()
    }

    /** Espera o servidor local responder (até [timeoutMs]). */
    fun waitReady(timeoutMs: Long = 45_000): Boolean {
        val until = System.currentTimeMillis() + timeoutMs
        while (System.currentTimeMillis() < until) {
            if (failed != null) return false
            try {
                val c = URL("$base/health").openConnection() as HttpURLConnection
                c.connectTimeout = 500
                c.readTimeout = 1000
                val ok = c.responseCode == 200
                c.disconnect()
                if (ok) return true
            } catch (_: Exception) { /* ainda subindo */ }
            Thread.sleep(120)
        }
        return false
    }

    /** "tablet · Samsung SM-X200" ou "celular · Motorola moto g54": aparece em Dispositivos no Telegram. */
    fun deviceName(context: Context): String {
        val model = listOfNotNull(Build.MANUFACTURER?.replaceFirstChar { it.uppercase() }, Build.MODEL).joinToString(" ").trim()
        val kind = if (context.resources.configuration.smallestScreenWidthDp >= 600) "tablet" else "celular"
        return if (model.isNotEmpty()) "$kind · $model" else kind
    }

    /** A porta de sempre, se estiver livre; senão, qualquer uma. */
    private fun freePort(): Int {
        val local = InetAddress.getByName("127.0.0.1")
        return try {
            ServerSocket(USUAL_PORT, 1, local).use { it.localPort }
        } catch (_: Exception) {
            ServerSocket(0, 1, local).use { it.localPort }
        }
    }

    /**
     * Copia assets/nodejs-project para a pasta do app quando o APK muda (instalação ou
     * atualização). Os dados ficam em outra pasta (files/data) e não são tocados.
     */
    private fun copyProject(context: Context): File {
        val dest = File(context.filesDir, "nodejs-project")
        val prefs = context.getSharedPreferences("alexandria", Context.MODE_PRIVATE)
        val stamp = context.packageManager.getPackageInfo(context.packageName, 0).lastUpdateTime
        if (dest.exists() && prefs.getLong("projectStamp", 0) == stamp) return dest
        dest.deleteRecursively()
        copyAssets(context, "nodejs-project", dest)
        prefs.edit().putLong("projectStamp", stamp).apply()
        return dest
    }

    private fun copyAssets(context: Context, path: String, dest: File) {
        val list = context.assets.list(path) ?: emptyArray()
        if (list.isEmpty()) {
            dest.parentFile?.mkdirs()
            context.assets.open(path).use { input -> dest.outputStream().use { input.copyTo(it) } }
            return
        }
        dest.mkdirs()
        for (name in list) copyAssets(context, "$path/$name", File(dest, name))
    }

    private fun randomHex(bytes: Int): String {
        val b = ByteArray(bytes)
        SecureRandom().nextBytes(b)
        return b.joinToString("") { "%02x".format(it) }
    }
}
