import { RiCompass3Line } from "@remixicon/react";
import { Link } from "@tanstack/react-router";
import { Empty } from "../components/kit";
import { Button } from "../ui/button";

export function NotFound() {
  return (
    <Empty
      icon={<RiCompass3Line size={18} />}
      title="Nothing here"
      action={
        <Button asChild variant="secondary" size="sm">
          <Link to="/">Go to Console</Link>
        </Button>
      }
    >
      This page does not exist in Console.
    </Empty>
  );
}
