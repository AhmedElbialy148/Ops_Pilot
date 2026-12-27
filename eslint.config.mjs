import next from "eslint-config-next/core-web-vitals";
import ts from "eslint-config-next/typescript";

const config = [
  { ignores: [".next/**", "node_modules/**", "coverage/**", "playwright-report/**", "test-results/**", "spikes/**", ".claude/**", "Project_Blueprint/**", "next-env.d.ts"] },
  ...next,
  ...ts,
];

export default config;
