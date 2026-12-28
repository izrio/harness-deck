package io.harnessdeck.jetbrains.ui

import com.intellij.openapi.project.DumbAware
import com.intellij.openapi.project.Project
import com.intellij.openapi.wm.ToolWindow
import com.intellij.openapi.wm.ToolWindowFactory
import com.intellij.openapi.wm.ex.ToolWindowManagerListener
import com.intellij.ui.content.ContentFactory
import io.harnessdeck.jetbrains.service.HarnessDeckProjectService
import java.util.concurrent.atomic.AtomicBoolean

class HarnessDeckToolWindowFactory : ToolWindowFactory, DumbAware {
    override fun createToolWindowContent(project: Project, toolWindow: ToolWindow) {
        val service = project.getService(HarnessDeckProjectService::class.java)
        val panel = service.createWebviewPanel(toolWindow.disposable)
        val content = ContentFactory.getInstance().createContent(panel.component, "", false)
        toolWindow.contentManager.addContent(content)

        val lastVisible = AtomicBoolean(toolWindow.isVisible)
        service.setChatVisible(lastVisible.get())
        project.messageBus.connect(toolWindow.disposable).subscribe(
            ToolWindowManagerListener.TOPIC,
            object : ToolWindowManagerListener {
                override fun stateChanged(toolWindowManager: com.intellij.openapi.wm.ToolWindowManager) {
                    val visible = toolWindow.isVisible
                    if (lastVisible.getAndSet(visible) != visible) {
                        service.setChatVisible(visible)
                    }
                }
            },
        )
    }
}
