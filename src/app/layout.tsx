import type { Metadata, Viewport } from "next";
import { Geist, Geist_Mono } from "next/font/google";
import "./globals.css";
import NowCastingBar from "./components/cast/NowCastingBar";
import Navbar from "./components/common/Navbar";
import ServiceWorkerRegistrar from "./components/common/ServiceWorkerRegistrar";
import ProfileGate from "./components/profile/ProfileGate";
import { listProfiles } from "@/db/queries";
import { visibleSessions } from "@/lib/chromecast/access";
import { getActiveProfile } from "@/lib/profile";

const geistSans = Geist({
  variable: "--font-geist-sans",
  subsets: ["latin"],
});

const geistMono = Geist_Mono({
  variable: "--font-geist-mono",
  subsets: ["latin"],
});

export const metadata: Metadata = {
  title: "LocalFlix",
  description: "LocalFlix — your self-hosted, Netflix-style media library.",
  // Home-screen title and status bar on iOS, alongside manifest.ts.
  appleWebApp: { capable: true, title: "LocalFlix", statusBarStyle: "black" },
};

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  themeColor: "#0a0a0a",
};

export default async function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  const activeProfile = await getActiveProfile();
  const profiles = listProfiles();

  return (
    <html
      lang="en"
      className={`${geistSans.variable} ${geistMono.variable} h-full antialiased`}
    >
      <body className="min-h-full flex flex-col">
        <ServiceWorkerRegistrar />
        {activeProfile ? (
          <>
            <Navbar activeProfile={activeProfile} profiles={profiles} />
            {children}
            {/* Keyed so switching profile never leaves the previous one's titles up. */}
            <NowCastingBar key={activeProfile.id} initial={visibleSessions(activeProfile)} />
          </>
        ) : (
          <ProfileGate profiles={profiles} />
        )}
      </body>
    </html>
  );
}
