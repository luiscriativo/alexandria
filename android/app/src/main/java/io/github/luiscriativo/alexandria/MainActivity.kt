package io.github.luiscriativo.alexandria

import android.annotation.SuppressLint
import android.content.Intent
import android.content.pm.PackageManager
import android.content.res.Configuration
import android.graphics.Color
import android.net.ConnectivityManager
import android.net.Network
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.provider.Settings
import android.util.Log
import android.util.TypedValue
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.webkit.ConsoleMessage
import android.webkit.JavascriptInterface
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.FrameLayout
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.ProgressBar
import android.widget.TextView
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.content.FileProvider
import androidx.core.content.pm.PackageInfoCompat
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import java.io.File

/**
 * Tela do app: as telas do Alexandria (as mesmas do computador) num WebView, servidas pelo Node
 * embutido. Enquanto o Node sobe, mostra a abertura com o logo.
 *
 * O app desenha de ponta a ponta e deixa livre o espaço das barras do sistema, do recorte da
 * câmera e do teclado; com uma obra aberta, as barras saem da frente (tela cheia).
 */
class MainActivity : ComponentActivity() {
    private lateinit var root: FrameLayout
    private lateinit var web: WebView
    private lateinit var splash: View
    private lateinit var status: TextView
    private lateinit var spinner: ProgressBar
    private lateinit var retry: Button
    private var loaded = false
    private var immersive = false
    private var darkTheme = false
    private var fileCallback: ValueCallback<Array<Uri>>? = null

    /**
     * A rede do aparelho mudou (o Wi-Fi conectou, os dados móveis voltaram): avisa as telas, que
     * pedem à parte principal para reconectar ao Telegram na hora. Sem isto, quem abria o app sem
     * internet só voltava a sincronizar fechando e abrindo o app.
     */
    private val networkCallback = object : ConnectivityManager.NetworkCallback() {
        override fun onAvailable(network: Network) {
            runOnUiThread { if (loaded) web.evaluateJavascript("window.alexandriaOnline && window.alexandriaOnline()", null) }
        }
    }
    private var watchingNetwork = false

    /** Seletor de arquivos do sistema: um arquivo (a configuração gerada pelo Admin)… */
    private val pickFile = registerForActivityResult(ActivityResultContracts.GetContent()) { uri ->
        fileCallback?.onReceiveValue(if (uri != null) arrayOf(uri) else null)
        fileCallback = null
    }

    /** …ou vários (as obras para a estante pessoal). */
    private val pickFiles = registerForActivityResult(ActivityResultContracts.GetMultipleContents()) { uris ->
        fileCallback?.onReceiveValue(if (uris.isNotEmpty()) uris.toTypedArray() else null)
        fileCallback = null
    }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        WindowCompat.setDecorFitsSystemWindows(window, false)
        darkTheme = (resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK) == Configuration.UI_MODE_NIGHT_YES

        web = WebView(this).apply {
            setBackgroundColor(background())
            overScrollMode = View.OVER_SCROLL_NEVER
            settings.javaScriptEnabled = true
            settings.domStorageEnabled = true
            settings.useWideViewPort = true
            settings.loadWithOverviewMode = true
            settings.setSupportZoom(false)
            settings.builtInZoomControls = false
            settings.textZoom = 100 // o tamanho das letras é escolhido no app
            settings.allowFileAccess = false
            settings.allowContentAccess = false
            addJavascriptInterface(Bridge(), "AlexandriaNative")
            webViewClient = object : WebViewClient() {
                override fun shouldOverrideUrlLoading(view: WebView, req: WebResourceRequest): Boolean {
                    // Só a página do app muda de endereço por aqui. Os capítulos dos livros abrem em
                    // quadros internos (blob:), que também passam por esta função e têm de seguir
                    if (!req.isForMainFrame) return false
                    val url = req.url
                    if (url.host == "127.0.0.1" && url.port == NodeRuntime.port) return false
                    if (url.scheme in listOf("http", "https", "tg", "mailto")) openExternal(url.toString())
                    return true
                }

                override fun onPageFinished(view: WebView, url: String) {
                    if (!loaded) {
                        loaded = true
                        splash.animate().alpha(0f).setDuration(250).withEndAction { splash.visibility = View.GONE }.start()
                    }
                }
            }
            webChromeClient = object : WebChromeClient() {
                override fun onConsoleMessage(m: ConsoleMessage): Boolean {
                    Log.println(if (m.messageLevel() == ConsoleMessage.MessageLevel.ERROR) Log.ERROR else Log.INFO, "AlexandriaWeb", "${m.message()} (${m.sourceId()}:${m.lineNumber()})")
                    return true
                }

                override fun onShowFileChooser(view: WebView, callback: ValueCallback<Array<Uri>>, params: FileChooserParams): Boolean {
                    fileCallback?.onReceiveValue(null)
                    fileCallback = callback
                    return try {
                        if (params.mode == FileChooserParams.MODE_OPEN_MULTIPLE) pickFiles.launch("*/*") else pickFile.launch("*/*")
                        true
                    } catch (_: Exception) {
                        fileCallback = null
                        Toast.makeText(this@MainActivity, "Este aparelho não tem um app para escolher arquivos.", Toast.LENGTH_LONG).show()
                        false
                    }
                }
            }
        }
        if (BuildConfig.DEBUG) WebView.setWebContentsDebuggingEnabled(true)
        // As capas que o WebView guardou da última vez têm no endereço o código da sessão anterior,
        // que muda a cada abertura: nunca seriam reaproveitadas. As capas ficam no cache da parte
        // principal (files/data/cache/images, com limite); estas cópias só ocupariam espaço.
        web.clearCache(true)

        splash = buildSplash()
        root = FrameLayout(this).apply {
            setBackgroundColor(background())
            addView(web, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
            addView(splash, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
        }
        setContentView(root)
        // Barras do sistema, recorte da câmera e teclado: as telas ficam no espaço que sobra
        ViewCompat.setOnApplyWindowInsetsListener(root) { v, insets ->
            val bars = insets.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout() or WindowInsetsCompat.Type.ime())
            v.setPadding(bars.left, bars.top, bars.right, bars.bottom)
            WindowInsetsCompat.CONSUMED
        }
        applyBars()

        try {
            getSystemService(ConnectivityManager::class.java)?.registerDefaultNetworkCallback(networkCallback)
            watchingNetwork = true
        } catch (_: Exception) { /* sem o aviso do sistema, a parte principal tenta de novo sozinha a cada 20 s */ }

        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                if (!loaded) { moveTaskToBack(true); return }
                // As telas decidem: fecham o leitor ou um aviso, voltam uma tela... ou devolvem false (sair).
                // Sair só guarda o app: a parte principal continua pronta para a próxima abertura
                web.evaluateJavascript("window.alexandriaBack ? window.alexandriaBack() : false") { result ->
                    if (result != "true") moveTaskToBack(true)
                }
            }
        })

        startNode()
    }

    private fun startNode() {
        status.text = "Abrindo…"
        spinner.visibility = View.VISIBLE
        retry.visibility = View.GONE
        Thread {
            // Só no APK de teste: "--es demo <pasta>" abre com o canal de demonstração e
            // "--es updateFeed <endereço>" põe um servidor local no lugar do GitHub (atualização)
            NodeRuntime.start(this, intent?.getStringExtra("demo"), intent?.getStringExtra("updateFeed"))
            val ok = NodeRuntime.waitReady()
            runOnUiThread {
                if (ok) web.loadUrl(NodeRuntime.appUrl)
                else {
                    status.text = NodeRuntime.failed ?: "O Alexandria demorou demais para abrir."
                    spinner.visibility = View.GONE
                    retry.visibility = View.VISIBLE
                }
            }
        }.start()
    }

    private fun background(): Int = Color.parseColor(if (immersive) "#0E0D0B" else if (darkTheme) "#151512" else "#E8E2D2")

    private fun buildSplash(): View {
        val dp = { v: Int -> TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, v.toFloat(), resources.displayMetrics).toInt() }
        val text = Color.parseColor(if (darkTheme) "#EDE6D6" else "#1B1A16")
        val text2 = Color.parseColor(if (darkTheme) "#B3AB98" else "#4A463C")
        status = TextView(this).apply {
            setTextColor(text2)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 15f)
            gravity = Gravity.CENTER
            setPadding(dp(24), 0, dp(24), 0)
        }
        spinner = ProgressBar(this)
        retry = Button(this).apply {
            this.text = "Fechar"
            visibility = View.GONE
            // O Node só pode subir uma vez por processo: depois de uma falha, a próxima abertura precisa
            // de um processo novo
            setOnClickListener { finishAndRemoveTask(); android.os.Process.killProcess(android.os.Process.myPid()) }
        }
        return LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER
            setBackgroundColor(background())
            isClickable = true
            addView(ImageView(this@MainActivity).apply { setImageResource(R.drawable.logo) }, LinearLayout.LayoutParams(dp(96), dp(96)))
            addView(TextView(this@MainActivity).apply {
                this.text = "ALEXANDRIA"
                setTextColor(text)
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 22f)
                letterSpacing = 0.2f
                typeface = android.graphics.Typeface.MONOSPACE
                gravity = Gravity.CENTER
                setPadding(0, dp(16), 0, dp(20))
            })
            addView(spinner, LinearLayout.LayoutParams(dp(32), dp(32)))
            addView(status, LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply { topMargin = dp(14) })
            addView(retry, LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply { topMargin = dp(10) })
        }
    }

    /** Cor atrás das barras do sistema e dos ícones delas (claros no escuro, escuros no claro); tela cheia com uma obra aberta. */
    private fun applyBars() {
        root.setBackgroundColor(background())
        WindowInsetsControllerCompat(window, window.decorView).apply {
            val lightIcons = darkTheme || immersive
            isAppearanceLightStatusBars = !lightIcons
            isAppearanceLightNavigationBars = !lightIcons
            if (immersive) {
                systemBarsBehavior = WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
                hide(WindowInsetsCompat.Type.systemBars())
            } else {
                show(WindowInsetsCompat.Type.systemBars())
            }
        }
    }

    override fun onDestroy() {
        if (watchingNetwork) {
            try { getSystemService(ConnectivityManager::class.java)?.unregisterNetworkCallback(networkCallback) } catch (_: Exception) { /* já saiu */ }
            watchingNetwork = false
        }
        super.onDestroy()
    }

    override fun onWindowFocusChanged(hasFocus: Boolean) {
        super.onWindowFocusChanged(hasFocus)
        if (hasFocus && immersive) applyBars() // voltou de outro app com uma obra aberta
    }

    private fun openExternal(url: String) {
        try {
            startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url)).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        } catch (_: Exception) {
            Toast.makeText(this, "Nenhum app para abrir este link: $url", Toast.LENGTH_LONG).show()
        }
    }

    /**
     * Atualização pelo próprio app: confere a versão nova que a parte principal baixou
     * (files/data/atualizacao, android/node-src/apk-updater.js) e chama a tela de instalação do
     * Android, onde a pessoa confirma. Devolve "" ou o motivo de não ter chamado.
     *
     * O caminho do arquivo não vem das telas: é sempre o dessa pasta. E o arquivo só segue se for
     * este mesmo app (o mesmo nome de pacote), mais novo e com a mesma assinatura; o Android
     * confere a assinatura de novo ao instalar.
     */
    private fun installUpdate(): String {
        val apk = File(filesDir, "data/atualizacao").listFiles { f -> f.isFile && f.name.endsWith(".apk") }?.maxByOrNull { it.lastModified() } ?: return "missing"
        val flags = if (Build.VERSION.SDK_INT >= 28) PackageManager.GET_SIGNING_CERTIFICATES else 0
        val theirs = try { packageManager.getPackageArchiveInfo(apk.absolutePath, flags) } catch (_: Exception) { null } ?: return "invalid"
        if (theirs.packageName != packageName) return "other-app"
        val mine = packageManager.getPackageInfo(packageName, flags)
        if (PackageInfoCompat.getLongVersionCode(theirs) <= PackageInfoCompat.getLongVersionCode(mine)) return "not-newer"
        if (Build.VERSION.SDK_INT >= 28) {
            // Em alguns aparelhos o sistema não informa a assinatura de um arquivo ainda não instalado:
            // aí a conferência fica só com o Android, na hora de instalar
            val a = theirs.signingInfo?.apkContentsSigners?.map { it.toCharsString() }?.toSet()
            val b = mine.signingInfo?.apkContentsSigners?.map { it.toCharsString() }?.toSet()
            if (!a.isNullOrEmpty() && !b.isNullOrEmpty() && a.intersect(b).isEmpty()) return "signature"
        }
        val uri = try { FileProvider.getUriForFile(this, "$packageName.atualizacao", apk) } catch (_: Exception) { return "failed" }
        val install = Intent(Intent.ACTION_VIEW).setDataAndType(uri, "application/vnd.android.package-archive").addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        runOnUiThread {
            try { startActivity(install) } catch (_: Exception) {
                Toast.makeText(this, "Este aparelho não abriu a tela de instalação.", Toast.LENGTH_LONG).show()
            }
        }
        return ""
    }

    /** O que as telas (android/web/api.js) podem pedir ao Android. */
    inner class Bridge {
        /** "light" ou "dark": o tema que as telas estão usando (pode ser diferente do sistema). */
        @JavascriptInterface fun setTheme(theme: String) {
            runOnUiThread { darkTheme = theme == "dark"; applyBars() }
        }

        /** Tela cheia (com uma obra aberta). */
        @JavascriptInterface fun setImmersive(on: Boolean) {
            runOnUiThread { immersive = on; applyBars() }
        }

        /** Tamanho das letras das telas, em porcentagem (100 = normal). */
        @JavascriptInterface fun setTextZoom(percent: Int) {
            runOnUiThread { web.settings.textZoom = percent.coerceIn(80, 160) }
        }

        /** O Android já deixa este app instalar as atualizações dele? ("Instalar apps desconhecidos") */
        @JavascriptInterface fun canInstall(): Boolean = try { packageManager.canRequestPackageInstalls() } catch (_: Exception) { false }

        /** Abre a tela do Android em que a pessoa dá essa permissão ao Alexandria. */
        @JavascriptInterface fun allowInstall() {
            runOnUiThread {
                try {
                    startActivity(Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:$packageName")))
                } catch (_: Exception) {
                    try { startActivity(Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES)) } catch (_: Exception) {
                        Toast.makeText(this@MainActivity, "Abra as Configurações do Android e permita que o Alexandria instale apps.", Toast.LENGTH_LONG).show()
                    }
                }
            }
        }

        /** Confere a versão baixada e chama a tela de instalação do Android ("" = chamou). */
        @JavascriptInterface fun installUpdate(): String = try { this@MainActivity.installUpdate() } catch (_: Exception) { "failed" }

        @JavascriptInterface fun openExternal(url: String) {
            if (url.startsWith("http://") || url.startsWith("https://") || url.startsWith("tg://")) runOnUiThread { this@MainActivity.openExternal(url) }
        }
    }
}
