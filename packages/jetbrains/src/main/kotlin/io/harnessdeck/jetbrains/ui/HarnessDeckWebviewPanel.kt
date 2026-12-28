package io.harnessdeck.jetbrains.ui

import com.google.gson.JsonElement
import com.intellij.openapi.Disposable
import com.intellij.openapi.util.Disposer
import java.awt.BorderLayout
import javax.swing.JComponent
import javax.swing.JLabel
import javax.swing.JPanel
import javax.swing.SwingConstants

class HarnessDeckWebviewPanel(
    parentDisposable: Disposable,
    resourceServer: WebviewResourceServer? = null,
    private val onWebviewMessage: (JsonElement) -> Unit,
    private val onError: (String) -> Unit = {},
) : Disposable {

    private val container = JPanel(BorderLayout())
    val component: JComponent = container
    @Volatile
    private var bridge: WebviewBridge? = null
    @Volatile
    private var attached = false

    init {
        Disposer.register(parentDisposable, this)
        if (resourceServer != null) {
            attachResourceServer(resourceServer)
        }
    }

    fun attachResourceServer(resourceServer: WebviewResourceServer) {
        if (attached || Disposer.isDisposed(this)) return
        attached = true

        val created = runCatching {
            JcefWebviewFactory.createIfSupported(
                parentDisposable = this,
                resourceServer = resourceServer,
                onWebviewMessage = onWebviewMessage,
                onError = onError,
            )
        }.onFailure { err ->
            onError("Failed to initialize JCEF webview: ${err::class.java.simpleName}: ${err.message}")
        }.getOrNull()

        container.removeAll()
        if (created == null) {
            bridge = null
            container.add(
                JLabel(
                    "JCEF is not available. Please ensure a JetBrains Runtime with JCEF is active and the 'Web Browser (JCEF)' plugin is enabled.",
                    SwingConstants.CENTER,
                ),
                BorderLayout.CENTER,
            )
        } else {
            bridge = created
            container.add(created.component, BorderLayout.CENTER)
        }
        container.revalidate()
        container.repaint()
    }

    fun postMessage(message: JsonElement) {
        bridge?.postMessage(message)
    }

    fun postSerializedMessage(rawJson: String) {
        bridge?.postSerializedMessage(rawJson)
    }

    override fun dispose() = Unit
}
