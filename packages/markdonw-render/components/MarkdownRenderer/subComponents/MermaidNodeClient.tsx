"use client";

import { type FC, useEffect, useId, useRef, useState } from "react";
import classes from "./MermaidNodeClient.module.scss";

// mermaid.renderは同じidで並行に呼ぶと描画先が衝突するため、呼び出しごとに一意にする
let renderCount = 0;

export const MermaidNodeClient: FC<{ code: string }> = ({ code }) => {
	const id = `mermaid-${useId().replace(/[^a-zA-Z0-9_-]/g, "")}`;
	const ref = useRef<HTMLDivElement>(null);
	const [rendered, setRendered] = useState(false);

	useEffect(() => {
		let cancelled = false;

		const draw = async () => {
			const { default: mermaid } = await import("mermaid");
			const theme =
				document.documentElement.dataset.colorTheme === "dark"
					? "dark"
					: "default";
			mermaid.initialize({
				startOnLoad: false,
				securityLevel: "strict",
				theme,
			});
			try {
				renderCount += 1;
				const { svg } = await mermaid.render(`${id}-${renderCount}`, code);
				if (!cancelled && ref.current) {
					ref.current.innerHTML = svg;
					setRendered(true);
				}
			} catch (e) {
				console.error(e);
				if (!cancelled) {
					setRendered(false);
				}
			}
		};

		draw();
		const observer = new MutationObserver(draw);
		observer.observe(document.documentElement, {
			attributes: true,
			attributeFilter: ["data-color-theme"],
		});

		return () => {
			cancelled = true;
			observer.disconnect();
		};
	}, [id, code]);

	return (
		<div className={classes.mermaid}>
			{!rendered && <pre>{code}</pre>}
			<div ref={ref} hidden={!rendered} />
		</div>
	);
};
