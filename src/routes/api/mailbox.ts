import { createFileRoute } from "@tanstack/react-router";
import { getRequestIP } from "@tanstack/react-start/server";
import { handleMailbox } from "../../lib/hax-mailbox.server";

export const Route = createFileRoute("/api/mailbox")({
  server: {
    handlers: {
      GET: ({ request }) => handleMailbox(request),
      POST: ({ request }) => handleMailbox(request, getRequestIP()),
    },
  },
});
