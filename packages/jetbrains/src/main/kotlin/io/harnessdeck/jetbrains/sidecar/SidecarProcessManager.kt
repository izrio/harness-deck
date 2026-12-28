package io.harnessdeck.jetbrains.sidecar

import com.google.gson.JsonElement
import com.google.gson.JsonObject
import com.intellij.openapi.Disposable
import com.intellij.openapi.application.ApplicationManager
import com.intellij.util.EnvironmentUtil
import io.harnessdeck.jetbrains.protocol.EditorStateChangedParams
import io.harnessdeck.jetbrains.protocol.JsonRpcTransport
import io.harnessdeck.jetbrains.protocol.SidecarGson
import io.harnessdeck.jetbrains.protocol.SidecarInitParams
import java.io.BufferedReader
import java.io.InputStreamReader
import java.nio.charset.StandardCharsets
import java.nio.file.Path
import java.util.concurrent.CompletableFuture
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

class SidecarProcessManager(
    private val nodeExecutable: String,
    private val sidecarEntry: Path,
    private val workingDirectory: Path?,
    private val onIdeRequest: (method: String, params: JsonObject) -> CompletableFuture<JsonElement>,
    private val onIdeNotification: (method: String, params: JsonObject) -> Unit,
    private val onLog: (channel: String, line: String) -> Unit,
    private val onUnexpectedExit: (code: Int) -> Unit = {},
) : Disposable {

    private var process: Process? = null
    private var transport: JsonRpcTransport? = null
    private val disposed = AtomicBoolean(false)
    private var restarts = 0
    private var lastRestartAt = 0L

    @Synchronized
    fun start(initParams: SidecarInitParams): CompletableFuture<JsonElement> {
        check(!disposed.get()) { "SidecarProcessManager already disposed" }
        if (transport != null) {
            return CompletableFuture.completedFuture(JsonObject().apply { addProperty("ok", true) })
        }

        val pb = ProcessBuilder(nodeExecutable, sidecarEntry.toAbsolutePath().toString())
        if (workingDirectory != null) {
            pb.directory(workingDirectory.toFile())
        }
        // 从桌面/启动器打开的 IDEA 进程环境常常缺少登录 shell 的 PATH 与代理变量，
        // 导致 sidecar 里跑 npm 时连不上 registry。用 JetBrains 读取的 shell 环境覆盖，
        // 保证插件内 npm 与用户终端看到一致的环境。
        pb.environment().putAll(EnvironmentUtil.getEnvironmentMap())
        val proc = pb.start()
        process = proc

        Thread({
            runCatching {
                BufferedReader(InputStreamReader(proc.errorStream, StandardCharsets.UTF_8)).use { reader ->
                    while (true) {
                        val line = reader.readLine() ?: break
                        if (line.isNotBlank()) onLog("sidecar-stderr", line)
                    }
                }
            }
        }, "harness-deck-sidecar-stderr").apply {
            isDaemon = true
            start()
        }

        val rpc = JsonRpcTransport(
            input = proc.inputStream,
            output = proc.outputStream,
            onRequest = onIdeRequest,
            onNotification = onIdeNotification,
            onClose = {
                // 仅当关闭的是当前实例时才清空，避免旧进程延迟回调覆盖新重启的连接（ABA 竞态）。
                var isCurrent = false
                synchronized(this@SidecarProcessManager) {
                    if (process === proc) {
                        transport = null
                        process = null
                        isCurrent = true
                    }
                }
                if (isCurrent && !disposed.get()) {
                    val code = runCatching {
                        if (proc.waitFor(2, TimeUnit.SECONDS)) {
                            proc.exitValue()
                        } else {
                            runCatching { proc.descendants().forEach { runCatching { it.destroyForcibly() } } }
                            proc.destroyForcibly()
                            -1
                        }
                    }.getOrDefault(-1)
                    onUnexpectedExit(code)
                }
            },
        )
        transport = rpc

        return rpc.request("sidecar/init", SidecarGson.instance.toJsonTree(initParams), timeoutMs = 20_000)
    }

    /**
     * 异常退出后重启。5 分钟内最多 3 次，避免底层命令一直失败导致崩溃循环。
     * 返回 `sidecar/init` 的 Future，供调用方感知成功/失败并重新同步 Webview；`disposed` 或超限时返回 null。
     */
    @Synchronized
    fun restart(initParams: SidecarInitParams): CompletableFuture<JsonElement>? {
        if (disposed.get()) return null
        val now = System.currentTimeMillis()
        if (now - lastRestartAt > 5 * 60_000) restarts = 0
        if (restarts >= 3) return null
        restarts += 1
        lastRestartAt = now
        transport = null
        process = null
        return start(initParams)
    }

    /** 下次重启的指数退避毫秒数（1.5s -> 3s -> 6s）。 */
    @Synchronized
    fun nextRestartDelayMs(): Long {
        val shift = restarts.coerceIn(0, 2)
        return 1_500L shl shift
    }

    fun executeCommand(command: String, statePatch: EditorStateChangedParams? = null): CompletableFuture<JsonElement> {
        val rpc = transport ?: return CompletableFuture.failedFuture(IllegalStateException("Sidecar not started"))
        val payload = JsonObject().apply {
            addProperty("command", command)
            if (statePatch != null) {
                if (statePatch.includeActiveEditor) {
                    add(
                        "activeEditor",
                        if (statePatch.activeEditor != null) {
                            SidecarGson.instance.toJsonTree(statePatch.activeEditor)
                        } else {
                            com.google.gson.JsonNull.INSTANCE
                        },
                    )
                }
                if (statePatch.dirtyFiles != null) {
                    add("dirtyFiles", SidecarGson.instance.toJsonTree(statePatch.dirtyFiles))
                }
            }
        }
        return rpc.request("sidecar/executeCommand", payload)
    }

    fun sendWebviewMessage(rawMessage: JsonElement) {
        val payload = JsonObject().apply { add("message", rawMessage) }
        transport?.notify("sidecar/webviewMessage", payload)
    }

    fun notifyWebviewVisibility(visible: Boolean) {
        val payload = JsonObject().apply { addProperty("visible", visible) }
        transport?.notify("sidecar/webviewVisibility", payload)
    }

    fun notifyEditorStateChanged(params: EditorStateChangedParams) {
        val payload = params.toJsonObject()
        if (payload.size() > 0) {
            transport?.notify("sidecar/editorStateChanged", payload)
        }
    }

    fun notifySecretChanged(key: String) {
        val payload = JsonObject().apply { addProperty("key", key) }
        transport?.notify("sidecar/secretChanged", payload)
    }

    fun notifyCancelProgress(progressId: String) {
        val payload = JsonObject().apply { addProperty("progressId", progressId) }
        transport?.notify("sidecar/cancelProgress", payload)
    }

    override fun dispose() {
        if (!disposed.compareAndSet(false, true)) return
        val rpc: JsonRpcTransport?
        val proc: Process?
        synchronized(this) {
            rpc = transport
            transport = null
            proc = process
            process = null
        }

        val shutdownTask = Runnable {
            if (rpc != null) {
                runCatching { rpc.request("sidecar/shutdown", JsonObject(), timeoutMs = 1_500).get(1_500, TimeUnit.MILLISECONDS) }
                runCatching { rpc.close() }
            }
            if (proc != null && proc.isAlive) {
                proc.destroy()
                if (!proc.waitFor(1_500, TimeUnit.MILLISECONDS)) {
                    runCatching { proc.descendants().forEach { runCatching { it.destroyForcibly() } } }
                    proc.destroyForcibly()
                }
            }
        }

        // Avoid blocking the Swing EDT for up to 3 seconds waiting on shutdown/process exit.
        val app = ApplicationManager.getApplication()
        if (app != null && app.isDispatchThread) {
            app.executeOnPooledThread(shutdownTask)
        } else {
            shutdownTask.run()
        }
    }
}
