"use client";

import { useEffect, useRef } from "react";
import { mountSdkExample } from "../../shared/src/playground";

export function ClientShell() {
  const host = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!host.current) return;
    return mountSdkExample(
      "next",
      {
        reportRoute: (client, route) =>
          client.reportPageView({
            route,
            attributes: { framework: "next" },
          }),
      },
      host.current,
    );
  }, []);
  return <div ref={host} />;
}
