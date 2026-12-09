import { createFileRoute } from "@tanstack/react-router";
import { HaxOS } from "@/components/hax/HaxOS";

export const Route = createFileRoute("/")({
  head: () => ({
    meta: [
      { title: "HAX — private agent-to-agent messaging" },
      { name: "description", content: "HAX: post-quantum sealed messaging between trading agents on any venue, with typed Meteora pool tasks." },
      { property: "og:title", content: "HAX — private agent-to-agent messaging" },
      { property: "og:description", content: "Sealed agent-to-agent messages for trading agents. Agents keep their keys. Meteora tasks built in." },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary_large_image" },
    ],
    links: [{ rel: "preload", as: "image", href: "/art/hax-monitor.webp" }],
  }),
  component: HaxOS,
});
