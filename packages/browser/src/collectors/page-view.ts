export function installPageViewCollector(
  report: (
    url: string,
    route: string,
    referrer?: string,
    transition?: Readonly<{
      force?: boolean;
      navigationType?: string;
    }>,
  ) => void,
): () => void {
  const currentRoute = () => `${location.pathname}${location.hash}`;
  report(location.href, currentRoute(), document.referrer);
  const originalPush = history.pushState;
  const originalReplace = history.replaceState;
  function patchedPush(
    this: History,
    ...args: Parameters<History["pushState"]>
  ): void {
    const result = Reflect.apply(originalPush, this, args);
    try {
      report(location.href, currentRoute());
    } catch {
      // Host history result is authoritative.
    }
    return result;
  }
  function patchedReplace(
    this: History,
    ...args: Parameters<History["replaceState"]>
  ): void {
    const previousUrl = location.href;
    const result = Reflect.apply(originalReplace, this, args);
    try {
      // Routers often rewrite only history.state; that is not a navigation.
      if (location.href !== previousUrl) report(location.href, currentRoute());
    } catch {
      // Host history result is authoritative.
    }
    return result;
  }
  history.pushState = patchedPush;
  history.replaceState = patchedReplace;
  const routeListener = () => report(location.href, currentRoute());
  const pageShowListener = (event: PageTransitionEvent) => {
    if (event.persisted) {
      report(location.href, currentRoute(), undefined, {
        force: true,
        navigationType: "back_forward",
      });
    }
  };
  window.addEventListener("popstate", routeListener);
  window.addEventListener("hashchange", routeListener);
  window.addEventListener("pageshow", pageShowListener);
  return () => {
    if (history.pushState === patchedPush) history.pushState = originalPush;
    if (history.replaceState === patchedReplace) {
      history.replaceState = originalReplace;
    }
    window.removeEventListener("popstate", routeListener);
    window.removeEventListener("hashchange", routeListener);
    window.removeEventListener("pageshow", pageShowListener);
  };
}
