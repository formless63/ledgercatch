import { appName } from "#/lib/app-name";

export function Brand({ large = false }: { large?: boolean }) {
	const size = large ? 46 : 28;
	return (
		<>
			<img
				alt=""
				className="shrink-0"
				width={size}
				height={size}
				src="/logo.svg"
			/>
			<span
				className={
					large
						? "text-[28px] leading-tight font-[745] tracking-[-0.045em] [overflow-wrap:anywhere]"
						: "sr-only max-w-44 text-base font-bold tracking-[-0.035em] sm:not-sr-only sm:truncate"
				}
			>
				{appName}
			</span>
		</>
	);
}
