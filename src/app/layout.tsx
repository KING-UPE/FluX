import type { Metadata, Viewport } from "next";
import { Inter } from "next/font/google";
import "./globals.css";
import Footer from "@/components/Footer";
import { ThemeProvider } from "@/lib/themeContext";
import { AUTHOR_URL, SITE_NAME, SITE_URL, SOCIAL_LINKS } from "@/lib/site";

// Served from our own domain, so the page still renders when Google Fonts is
// slow or blocked.
const inter = Inter({ variable: "--font-inter", subsets: ["latin"], display: "swap" });

const TITLE = "Flux by King UPE – Free P2P File Transfer, No Cloud";
const DESCRIPTION =
  "Send files and folders straight from one device to another in your browser. Free, encrypted and peer-to-peer, with no sign-up, no cloud and no size limit.";
const SHARE_IMAGE = {
  url: `${SITE_URL}/og-image.jpg`,
  width: 1200,
  height: 630,
  alt: "Flux by King UPE: instant P2P file transfer between a phone, a laptop and folders",
};

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  themeColor: "#050505",
};

export const metadata: Metadata = {
  metadataBase: new URL(SITE_URL),
  title: {
    default: TITLE,
    template: `%s | ${SITE_NAME}`,
  },
  description: DESCRIPTION,
  manifest: "/manifest.json",
  icons: {
    icon: [
      { url: "/favicon-32.png", sizes: "32x32", type: "image/png" },
      { url: "/icon-192.png", sizes: "192x192", type: "image/png" },
    ],
    apple: { url: "/apple-touch-icon.png", sizes: "180x180", type: "image/png" },
  },
  appleWebApp: { capable: true, title: "Flux", statusBarStyle: "black" },
  keywords: [
    "Flux",
    "Flux by King UPE",
    "King UPE",
    "KING-UPE",
    "P2P file transfer",
    "LAN file transfer",
    "WebRTC file sharing",
    "send files between phone and PC",
    "local network file transfer",
    "share files without internet",
    "direct file transfer",
    "free file sharing app",
    "no cloud file transfer",
    "Wi-Fi file transfer",
    "cross-device file sharing",
    "send folder to phone",
    "browser file transfer",
    "instant file sharing",
  ],
  authors: [{ name: "King UPE", url: "https://github.com/KING-UPE" }],
  creator: "King UPE",
  publisher: "King UPE",
  robots: {
    index: true,
    follow: true,
    googleBot: {
      index: true,
      follow: true,
      "max-video-preview": -1,
      "max-image-preview": "large",
      "max-snippet": -1,
    },
  },
  alternates: {
    canonical: SITE_URL,
  },
  openGraph: {
    title: TITLE,
    description: DESCRIPTION,
    url: SITE_URL,
    siteName: SITE_NAME,
    type: "website",
    locale: "en_US",
    images: [SHARE_IMAGE],
  },
  twitter: {
    card: "summary_large_image",
    title: TITLE,
    description: DESCRIPTION,
    images: [SHARE_IMAGE],
    creator: "@Upe_Dasanayaka",
  },
  category: "technology",
};

// JSON-LD Structured Data for rich search results
const jsonLd = {
  "@context": "https://schema.org",
  "@type": "WebApplication",
  name: "Flux",
  alternateName: SITE_NAME,
  url: SITE_URL,
  image: SHARE_IMAGE.url,
  description: DESCRIPTION,
  applicationCategory: "UtilitiesApplication",
  operatingSystem: "Any (Web Browser)",
  offers: {
    "@type": "Offer",
    price: "0",
    priceCurrency: "USD",
  },
  author: {
    "@type": "Person",
    "@id": `${AUTHOR_URL}/#person`,
    name: "Upendra Dasanayaka",
    alternateName: "King UPE",
    url: AUTHOR_URL,
    sameAs: Object.values(SOCIAL_LINKS),
  },
  featureList: [
    "Peer-to-peer file transfer",
    "No file size limit",
    "No cloud storage needed",
    "Works on LAN and Internet",
    "WebRTC encrypted transfer",
    "Folder transfer support",
    "Multi-device broadcast",
    "QR code room sharing",
  ],
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html
      lang="en"
      className={`${inter.variable} h-full antialiased`}
    >
      <head>
        <script
          type="application/ld+json"
          dangerouslySetInnerHTML={{ __html: JSON.stringify(jsonLd) }}
        />
      </head>
      <body className="min-h-full flex flex-col">
        <ThemeProvider>
          {children}
          <Footer />
        </ThemeProvider>
      </body>
    </html>
  );
}
