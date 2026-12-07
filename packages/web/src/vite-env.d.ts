/// <reference types="vite/client" />

declare const __APP_BUILD_ID__: string;
declare const __APP_BUILT_AT__: string;

interface ImportMetaEnv {
  readonly VITE_UPDATE_REPO?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
