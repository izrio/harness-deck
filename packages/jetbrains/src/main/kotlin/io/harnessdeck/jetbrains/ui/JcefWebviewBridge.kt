package io.harnessdeck.jetbrains.ui

import com.google.gson.JsonElement
import com.google.gson.JsonParser
import com.intellij.ide.BrowserUtil
import com.intellij.ide.ui.LafManager
import com.intellij.ide.ui.LafManagerListener
import com.intellij.openapi.Disposable
import com.intellij.openapi.application.ApplicationManager
import com.intellij.openapi.util.Disposer
import com.intellij.ui.JBColor
import com.intellij.ui.jcef.JBCefApp
import com.intellij.ui.jcef.JBCefBrowser
import com.intellij.ui.jcef.JBCefBrowserBase
import com.intellij.ui.jcef.JBCefJSQuery
import io.harnessdeck.jetbrains.protocol.SidecarGson
import org.cef.browser.CefBrowser
import org.cef.browser.CefFrame
import org.cef.handler.CefLifeSpanHandlerAdapter
import org.cef.handler.CefLoadHandlerAdapter
import org.cef.handler.CefRequestHandlerAdapter
import org.cef.network.CefRequest
import java.net.URI
import java.util.concurrent.ConcurrentLinkedQueue
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean
import javax.swing.JComponent

private val CONTROL_CHAR_REGEX = Regex("[\\u0000-\\u001F\\u007F]")

private fun isSafeExternalHttpUrl(raw: String): Boolean {
    if (raw.isBlank() || CONTROL_CHAR_REGEX.containsMatchIn(raw)) return false
    return runCatching {
        val scheme = URI(raw).scheme?.lowercase()
        scheme == "http" || scheme == "https"
    }.getOrDefault(false)
}

internal interface WebviewBridge : Disposable {
    val component: JComponent
    fun postMessage(message: JsonElement)
    fun postSerializedMessage(rawJson: String)
}

internal object JcefWebviewFactory {
    fun createIfSupported(
        parentDisposable: Disposable,
        resourceServer: WebviewResourceServer,
        onWebviewMessage: (JsonElement) -> Unit,
        onError: (String) -> Unit,
    ): WebviewBridge? {
        if (!JBCefApp.isSupported()) return null
        return JcefWebviewBridge(parentDisposable, resourceServer, onWebviewMessage, onError)
    }
}

private class JcefWebviewBridge(
    parentDisposable: Disposable,
    private val resourceServer: WebviewResourceServer,
    private val onWebviewMessage: (JsonElement) -> Unit,
    private val onError: (String) -> Unit,
) : WebviewBridge {

    private val allowedPrefix: String = resourceServer.originPrefix()
    private val browser: JBCefBrowser = JBCefBrowser()
    private val jsQuery: JBCefJSQuery = JBCefJSQuery.create(browser as JBCefBrowserBase)
    override val component: JComponent = browser.component

    @Volatile
    private var pageLoaded = false
    private val disposed = AtomicBoolean(false)
    private val pendingJsonQueue = ConcurrentLinkedQueue<String>()
    private val drainScheduled = AtomicBoolean(false)
    private val dispatchExecutor = Executors.newSingleThreadExecutor { r ->
        Thread(r, "harness-deck-jcef-dispatch").apply { isDaemon = true }
    }

    private val requestHandler = object : CefRequestHandlerAdapter() {
        override fun onBeforeBrowse(
            cefBrowser: CefBrowser,
            frame: CefFrame,
            request: CefRequest,
            userGesture: Boolean,
            isRedirect: Boolean,
        ): Boolean {
            val url = request.url.orEmpty()
            if (url.isEmpty() || url == "about:blank" || url.startsWith(allowedPrefix)) {
                return false
            }
            if (frame.isMain && isSafeExternalHttpUrl(url)) {
                runCatching { BrowserUtil.browse(url) }
            }
            return true
        }
    }

    private val lifeSpanHandler = object : CefLifeSpanHandlerAdapter() {
        override fun onBeforePopup(
            cefBrowser: CefBrowser,
            frame: CefFrame,
            targetUrl: String?,
            targetFrameName: String?,
        ): Boolean {
            val url = targetUrl.orEmpty()
            if (url.isNotEmpty() && isSafeExternalHttpUrl(url)) {
                runCatching { BrowserUtil.browse(url) }
            }
            return true
        }
    }

    private val loadHandler = object : CefLoadHandlerAdapter() {
        override fun onLoadEnd(cefBrowser: CefBrowser, frame: CefFrame, httpStatusCode: Int) {
            if (!frame.isMain) return
            val currentUrl = cefBrowser.url
            if (!isAllowedUrl(currentUrl)) {
                pageLoaded = false
                return
            }
            pageLoaded = true
            val injectCall = jsQuery.inject("payload")
            val bootstrap = """
                (function () {
                  window.__harnessDeckSendToIde = function (payload) {
                    $injectCall
                  };
                  var q = window.__harnessDeckPendingOutgoing;
                  if (Array.isArray(q) && q.length > 0) {
                    window.__harnessDeckPendingOutgoing = [];
                    for (var i = 0; i < q.length; i++) {
                      window.__harnessDeckSendToIde(q[i]);
                    }
                  }
                })();
            """.trimIndent()
            cefBrowser.executeJavaScript(bootstrap, currentUrl, 0)
            syncThemeClass()
        }
    }

    init {
        Disposer.register(parentDisposable, this)

        jsQuery.addHandler { rawJson ->
            runCatching {
                val parsed = JsonParser.parseString(rawJson)
                onWebviewMessage(parsed)
            }.onFailure { err ->
                onError("Invalid webview message: ${err.message}")
            }
            null
        }

        browser.jbCefClient.addRequestHandler(requestHandler, browser.cefBrowser)
        browser.jbCefClient.addLifeSpanHandler(lifeSpanHandler, browser.cefBrowser)
        browser.jbCefClient.addLoadHandler(loadHandler, browser.cefBrowser)

        val bus = ApplicationManager.getApplication().messageBus.connect(this)
        bus.subscribe(
            LafManagerListener.TOPIC,
            LafManagerListener { _: LafManager -> syncThemeClass() },
        )

        browser.loadURL(resourceServer.entryUrl())
    }

    private fun isAllowedUrl(url: String?): Boolean =
        url != null && url.startsWith(allowedPrefix)

    override fun postMessage(message: JsonElement) {
        if (!pageLoaded || disposed.get()) return
        postSerializedMessage(SidecarGson.instance.toJson(message))
    }

    override fun postSerializedMessage(rawJson: String) {
        if (!pageLoaded || disposed.get()) return
        pendingJsonQueue.add(rawJson)
        scheduleDrain()
    }

    private fun toJsStringLiteral(raw: String): String =
        SidecarGson.instance.toJson(raw)
            .replace("\u2028", "\\u2028")
            .replace("\u2029", "\\u2029")

    private fun scheduleDrain() {
        if (drainScheduled.compareAndSet(false, true)) {
            runCatching {
                dispatchExecutor.execute { drainQueue() }
            }.onFailure {
                drainScheduled.set(false)
            }
        }
    }

    private fun drainQueue() {
        try {
            while (!disposed.get() && pageLoaded) {
                val batch = ArrayList<String>(32)
                while (batch.size < 64) {
                    val next = pendingJsonQueue.poll() ?: break
                    batch += next
                }
                if (batch.isEmpty()) break
                val currentUrl = browser.cefBrowser.url
                if (!isAllowedUrl(currentUrl)) break
                val script = if (batch.size == 1) {
                    val literal = toJsStringLiteral(batch[0])
                    "window.__harnessDeckReceiveFromHost && window.__harnessDeckReceiveFromHost(JSON.parse($literal));"
                } else {
                    val arrayLiteral = toJsStringLiteral(batch.joinToString(prefix = "[", postfix = "]", separator = ","))
                    "(function(){var fn=window.__harnessDeckReceiveFromHost;if(!fn)return;var arr=JSON.parse($arrayLiteral);for(var i=0;i<arr.length;i++)fn(arr[i]);})();"
                }
                browser.cefBrowser.executeJavaScript(script, currentUrl, 0)
            }
        } catch (err: Throwable) {
            if (!disposed.get()) {
                onError("Failed to dispatch webview message: ${err.message}")
            }
        } finally {
            drainScheduled.set(false)
            if (!disposed.get() && pageLoaded && pendingJsonQueue.isNotEmpty()) {
                scheduleDrain()
            }
        }
    }

    private fun syncThemeClass() {
        if (!pageLoaded) return
        val currentUrl = browser.cefBrowser.url
        if (!isAllowedUrl(currentUrl)) return
        val isDark = !JBColor.isBright()
        val script = """
            if (document.body) {
              document.body.classList.toggle('ide-dark', $isDark);
              document.body.classList.toggle('ide-light', ${!isDark});
            }
        """.trimIndent()
        browser.cefBrowser.executeJavaScript(script, currentUrl, 0)
    }

    override fun dispose() {
        disposed.set(true)
        pageLoaded = false
        pendingJsonQueue.clear()
        dispatchExecutor.shutdownNow()
        runCatching { browser.jbCefClient.removeRequestHandler(requestHandler, browser.cefBrowser) }
        runCatching { browser.jbCefClient.removeLifeSpanHandler(lifeSpanHandler, browser.cefBrowser) }
        runCatching { browser.jbCefClient.removeLoadHandler(loadHandler, browser.cefBrowser) }
        Disposer.dispose(jsQuery)
        Disposer.dispose(browser)
    }
}
