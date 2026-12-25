import type { Metadata, Viewport } from "next";
import { Analytics } from "@vercel/analytics/next";
import { TimeZoneSync } from "@/components/system/TimeZoneSync";
import "@fontsource-variable/bricolage-grotesque";
import "@fontsource-variable/instrument-sans";
import "./globals.css";

export const metadata: Metadata = {
  title: {
    default: "WorkPulse — Know who's free, who's slammed, who's shipping",
    template: "%s · WorkPulse",
  },
  description:
    "WorkPulse gives freelancer teams a live view of everyone's free hours, the client work on their plate, and how close each task is to done.",
  applicationName: "WorkPulse",
  robots: { index: true, follow: true },
  openGraph: {
    title: "WorkPulse — Team availability, decoded",
    description: "Live workload, free hours and client tasks for freelancer teams.",
    type: "website",
  },
};

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  themeColor: "#f4f6f8",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>
        <TimeZoneSync />
        {children}
        {/*
          Insights only exist on Vercel — self-hosted builds would request
          /_vercel/insights/script.js and 404 it (which the e2e console
          check rightly flags as a runtime error).
        */}
        {process.env.VERCEL ? <Analytics /> : null}
      </body>
    </html>
  );
}
