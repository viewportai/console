import { RiRefreshLine } from "@remixicon/react";
import { ErrorState } from "../components/kit";
import { isChunkError } from "../lib/stale-build";
import { Button } from "../ui/button";

/** The router's error screen: a stale build gets a clear way forward; anything else, the error in plain words. */
export function RouteError({ error }: { error: unknown }) {
  if (isChunkError(error)) return <StaleBuildNotice />;
  return (
    <div className="p-4 md:p-6">
      <ErrorState error={error} retry={() => window.location.reload()} />
    </div>
  );
}

export function StaleBuildNotice() {
  return (
    <div className="grid min-h-[60dvh] place-items-center p-6" role="alert" data-state="stale-build">
      <div className="max-w-sm text-center">
        <p className="text-[15px] font-medium">Console was updated. Reload to continue.</p>
        <p className="mt-1.5 text-sm text-muted">A newer version of the page is available.</p>
        <Button className="mt-5" size="sm" onClick={() => window.location.reload()}>
          <RiRefreshLine size={15} /> Reload
        </Button>
      </div>
    </div>
  );
}
