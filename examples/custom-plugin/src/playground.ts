import { mountSdkExample } from "../../shared/src/playground";
import { visibilityPlugin } from "./index";

mountSdkExample("custom-plugin", {
  install(client) {
    const result = client.use?.(visibilityPlugin());
    return result?.ok ? result.dispose : undefined;
  },
});
