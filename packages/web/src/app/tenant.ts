import { useSearch } from "@tanstack/react-router";

/** The tenant filter from the URL (`?tenant=`, DESIGN 3.6), shared by every screen. */
export function useTenant(): string | undefined {
  const search = useSearch({ strict: false }) as { tenant?: string };
  return search.tenant;
}
