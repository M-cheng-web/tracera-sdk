<script lang="ts">
  import { onMount } from "svelte";
  import { mountSdkExample } from "../../shared/src/playground";

  let host: HTMLDivElement;
  onMount(() =>
    mountSdkExample(
      "svelte",
      {
        reportRoute: (client, route) =>
          client.reportPageView({
            route,
            attributes: { framework: "svelte" },
          }),
      },
      host,
    ),
  );
</script>

<div bind:this={host}></div>
