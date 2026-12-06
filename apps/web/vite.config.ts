import preact from '@preact/preset-vite';
import { defineConfig, type HtmlTagDescriptor, loadEnv, type Plugin } from 'vite';

/**
 * NFR-11: the faces painted first start loading with the HTML: Arabic body text, and Montserrat
 * 400, which draws the Latin glyphs of every page (spaces and digits in Arabic text too, FIX-28).
 */
const FONT =
  /^assets\/(?:ibm-plex-sans-arabic-arabic-400-normal|montserrat-latin-400-normal)-[\w-]+\.woff2$/;
/** The shell chunk every signed-in page needs next, fetched while /session is answered. */
const SHELL = /^assets\/shell-[\w-]+\.js$/;

const tag = (attrs: Record<string, string>): HtmlTagDescriptor => ({
  tag: 'link',
  attrs,
  injectTo: 'head',
});

function preloads(): Plugin {
  return {
    name: 'beh-preloads',
    apply: 'build',
    transformIndexHtml: {
      order: 'post',
      handler: (_html, ctx) => {
        const files = Object.keys(ctx.bundle ?? {}).sort();
        return [
          ...files
            .filter((f) => FONT.test(f))
            .map((f) =>
              tag({
                rel: 'preload',
                href: `/${f}`,
                as: 'font',
                type: 'font/woff2',
                crossorigin: '',
              }),
            ),
          ...files
            .filter((f) => SHELL.test(f))
            .map((f) => tag({ rel: 'modulepreload', href: `/${f}` })),
        ];
      },
    },
  };
}

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, '../..', '');
  return {
    plugins: [preact(), preloads()],
    server: { proxy: { '/api': `http://localhost:${env.PORT ?? 3000}` } },
  };
});
