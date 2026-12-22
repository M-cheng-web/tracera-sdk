package io.tracera.consumer

import androidx.compose.runtime.Composable
import androidx.fragment.app.FragmentActivity
import io.tracera.sdk.TraceraClient
import io.tracera.sdk.TraceraComposeScreen
import io.tracera.sdk.TraceraFragmentIntegration

object OptionalUiUsage {
    fun fragments(activity: FragmentActivity, client: TraceraClient): AutoCloseable =
        TraceraFragmentIntegration.install(activity, client)

    @Composable
    fun compose(client: TraceraClient) {
        TraceraComposeScreen(client, "Orders")
    }
}
