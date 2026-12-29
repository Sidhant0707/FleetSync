import "@fontsource-variable/inter/wght.css";
import "@fontsource-variable/dm-sans/wght.css";
import "maplibre-gl/dist/maplibre-gl.css";
import "./dispatch.css";
import "./reports.css";
import type { ReactNode } from "react";

export const metadata = {
  title: "FleetSync · Dispatch",
  description: "FleetSync dispatch simulation",
  icons: { icon: "/fleet.svg" },
};
export default function Layout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
