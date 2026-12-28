package io.harnessdeck.jetbrains.ide

import com.intellij.openapi.application.ApplicationManager
import com.intellij.openapi.project.Project
import java.util.concurrent.CompletableFuture

object TerminalRunnerHelper {
    private val SAFE_ENV_KEY_REGEX = Regex("^[A-Za-z_][A-Za-z0-9_]*$")
    private val STRIP_CONTROL_REGEX = Regex("[\\u0000\\r\\n]")
    private val PS_SINGLE_QUOTE_REGEX = Regex("['\\u2018\\u2019\\u201A\\u201B]")

    fun runCommands(
        project: Project,
        name: String,
        cwd: String,
        commands: List<String>,
        env: Map<String, String> = emptyMap(),
    ): CompletableFuture<Void> {
        val future = CompletableFuture<Void>()
        val isWindows = System.getProperty("os.name").orEmpty().lowercase().contains("win")
        val envSetup = env.entries
            .filter { (k, _) -> SAFE_ENV_KEY_REGEX.matches(k) }
            .map { (k, v) ->
                val cleaned = STRIP_CONTROL_REGEX.replace(v, "")
                if (isWindows) {
                    val escaped = PS_SINGLE_QUOTE_REGEX.replace(cleaned, "''")
                    "\$env:$k='$escaped'"
                } else {
                    val escaped = cleaned.replace("'", "'\\''")
                    "export $k='$escaped'"
                }
            }
        val joined = (envSetup + commands).joinToString(if (isWindows) "; " else " && ")
        ApplicationManager.getApplication().invokeLater {
            try {
                val mgr = org.jetbrains.plugins.terminal.TerminalToolWindowManager.getInstance(project)
                val widget = mgr.createShellWidget(cwd, name, true, true)
                widget.sendCommandToExecute(joined)
                future.complete(null)
            } catch (t: Throwable) {
                future.completeExceptionally(t)
            }
        }
        return future
    }
}
