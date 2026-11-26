import { cleanup } from "@testing-library/react";
import { afterEach } from "vitest";

// jsdom lacks layout APIs the UI calls.
if (!Element.prototype.scrollIntoView) Element.prototype.scrollIntoView = () => {};
if (!("ResizeObserver" in globalThis))
  (globalThis as { ResizeObserver?: unknown }).ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };

afterEach(() => cleanup());
