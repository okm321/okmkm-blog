import { ColorThemeProvider } from "@/providers/ColorThemeProvider";
import {
	Figtree,
	JetBrains_Mono,
	Rubik_Doodle_Shadow,
	Zen_Kaku_Gothic_New,
} from "next/font/google";
import "@/styles/styles.scss";
import { Footer } from "@/components/shared/Footer";
import { Header } from "@/components/shared/Header";
import { Layout } from "@/components/shared/Layout";
import { Main } from "@/components/shared/Main";
import { Preload } from "@/components/shared/Preload";
import { GoogleAnalytics, GoogleTagManager } from "@next/third-parties/google";
import type { Metadata } from "next";
import Script from "next/script";

const RubikDoodleShadowFont = Rubik_Doodle_Shadow({
	weight: "400",
	variable: "--font_rubik_doodle_shadow",
	subsets: ["latin"],
});

const ZenKakuGothicNewFont = Zen_Kaku_Gothic_New({
	weight: ["400", "500", "700"],
	variable: "--font_zen_kaku_gothic_new",
	subsets: ["latin"],
	preload: false,
});

const FigtreeFont = Figtree({
	variable: "--font_figtree",
	subsets: ["latin"],
});

const JetBrainsMonoFont = JetBrains_Mono({
	variable: "--font_jetbrains_mono",
	subsets: ["latin"],
	preload: false,
});

export const metadata: Metadata = {
	title: {
		default: "okmkm.log",
		template: "%s | okmkm.log",
	},
	metadataBase: new URL("https://blog.okmkm.dev"),
	description: "webエンジニアのokmkmの技術ブログです。",
	openGraph: {
		images: [
			{
				url: "/opengraph-image",
				width: 1200,
				height: 630,
			},
		],
	},
};

export default function RootLayout({
	children,
}: Readonly<{
	children: React.ReactNode;
}>) {
	return (
		<html
			lang="ja"
			suppressHydrationWarning
			className={`${RubikDoodleShadowFont.variable} ${ZenKakuGothicNewFont.variable} ${FigtreeFont.variable} ${JetBrainsMonoFont.variable}`}
		>
			<head>
				<script
					// biome-ignore lint/security/noDangerouslySetInnerHtml: This is a script tag
					dangerouslySetInnerHTML={{
						__html: `!function(){const e=window.matchMedia("(prefers-color-scheme: dark)").matches?"dark":"light",t=localStorage.getItem("okmkm-blog-color-theme"),o="system"===t||null==t?e:"light"===t?"light":"dark";window.document.documentElement.dataset.colorTheme=o}();`,
					}}
				/>
				<Script
					src="https://unpkg.com/@google/model-viewer/dist/model-viewer.min.js"
					type="module"
					crossOrigin="anonymous"
				/>
				<Preload />
				<GoogleAnalytics gaId={process.env.GA_ID as string} />
				<GoogleTagManager gtmId={process.env.GTM_ID as string} />
			</head>
			<body>
				<ColorThemeProvider>
					<Layout
						header={<Header />}
						main={<Main>{children}</Main>}
						footer={<Footer />}
					/>
				</ColorThemeProvider>
			</body>
		</html>
	);
}
