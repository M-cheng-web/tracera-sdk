package io.tracera.sdk

import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.fragment.app.Fragment
import androidx.fragment.app.FragmentActivity
import androidx.fragment.app.FragmentManager
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Optional Fragment observer. Applications using it should set
 * [TraceraOptions.enableActivityScreenIntegration] to false so one screen fact has one owner.
 */
class TraceraFragmentIntegration private constructor(
    private val activity: FragmentActivity,
    private val callbacks: FragmentManager.FragmentLifecycleCallbacks,
) : AutoCloseable {
    private val closed = AtomicBoolean(false)

    override fun close() {
        if (closed.compareAndSet(false, true)) {
            runCatching {
                activity.supportFragmentManager.unregisterFragmentLifecycleCallbacks(callbacks)
            }
        }
    }

    companion object {
        @JvmStatic
        fun install(activity: FragmentActivity, client: TraceraClient): TraceraFragmentIntegration {
            val callbacks = object : FragmentManager.FragmentLifecycleCallbacks() {
                override fun onFragmentResumed(manager: FragmentManager, fragment: Fragment) {
                    if (!fragment.isHidden) {
                        runCatching { client.screenView(fragment.javaClass.name) }
                            .onFailure { client.recordDiagnostic("FRAGMENT_INTEGRATION_FAILED", it.message) }
                    }
                }

                override fun onFragmentPaused(manager: FragmentManager, fragment: Fragment) {
                    if (!fragment.isHidden) {
                        runCatching { client.screenEnd("background") }
                            .onFailure { client.recordDiagnostic("FRAGMENT_INTEGRATION_FAILED", it.message) }
                    }
                }
            }
            runCatching {
                activity.supportFragmentManager.registerFragmentLifecycleCallbacks(callbacks, true)
            }.onFailure { client.recordDiagnostic("FRAGMENT_INTEGRATION_FAILED", it.message) }
            return TraceraFragmentIntegration(activity, callbacks)
        }
    }
}

internal class TraceraComposeScreenOwner(
    private val client: TraceraClient,
    private val name: String,
) : AutoCloseable {
    private val closed = AtomicBoolean(false)
    private val screen: String? = runCatching { client.enterScreen(name) }
        .onFailure { client.recordDiagnostic("COMPOSE_INTEGRATION_FAILED", it.message) }
        .getOrNull()

    override fun close() {
        if (closed.compareAndSet(false, true)) {
            // During an animated transition the next destination is entered before this one leaves.
            runCatching { screen?.let { client.exitScreen(it, "navigation") } }
                .onFailure { client.recordDiagnostic("COMPOSE_INTEGRATION_FAILED", it.message) }
        }
    }
}

/** Reports one Compose destination while it is present in the composition. */
@Composable
fun TraceraComposeScreen(client: TraceraClient, name: String) {
    DisposableEffect(client, name) {
        val owner = TraceraComposeScreenOwner(client, name)
        onDispose(owner::close)
    }
}
