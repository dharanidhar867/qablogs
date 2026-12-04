/// <reference types="vite/client" />
// Function modules for convex-test: every .ts/.js file except tests and other multi-dot files
// (Convex itself skips those when deploying).
export const modules = import.meta.glob(["./**/*.ts", "./**/*.js", "!./**/*.*.ts", "!./**/*.*.js"]);
