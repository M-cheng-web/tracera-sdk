"use strict";

const { contextBridge } = require("electron");

contextBridge.exposeInMainWorld(
  "traceraElectronRuntime",
  Object.freeze({
    renderer: true,
    electronVersion: process.versions.electron,
    chromeVersion: process.versions.chrome,
  }),
);
