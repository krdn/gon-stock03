import { defineConfig, type UserConfig } from 'vite';
import react from '@vitejs/plugin-react';

/**
 * Vite 개발 서버의 `/api` 프록시 타깃 URL을 해석하고,
 * 격리 개발 모드(`STOCK_DEV_DEMO_ONLY=1`)에서 상시 운영 포트(`4303`/`4304`)로의 교차 프록시를 원천 차단한다.
 */
export function resolveViteApiProxyTarget(env: NodeJS.ProcessEnv = process.env): string {
  const demoOnly = env.STOCK_DEV_DEMO_ONLY?.trim() === '1';
  const rawTarget = env.STOCK_API_PROXY_TARGET?.trim() || 'http://127.0.0.1:4304';

  let parsed: URL;
  try {
    parsed = new URL(rawTarget);
  } catch {
    throw new Error(`유효하지 않은 STOCK_API_PROXY_TARGET URL입니다: ${rawTarget}`);
  }

  if (
    parsed.protocol !== 'http:' ||
    (parsed.hostname !== '127.0.0.1' && parsed.hostname !== 'localhost') ||
    parsed.username !== '' ||
    parsed.password !== ''
  ) {
    throw new Error(
      `STOCK_API_PROXY_TARGET은 로컬 루프백 http://127.0.0.1:<port> 주소만 허용됩니다: ${rawTarget}`,
    );
  }

  const effectivePort = parsed.port ? Number(parsed.port) : 80;
  if (!Number.isInteger(effectivePort) || effectivePort < 1 || effectivePort > 65535) {
    throw new Error(`유효하지 않은 STOCK_API_PROXY_TARGET 포트입니다: ${rawTarget}`);
  }

  if (demoOnly && (effectivePort === 4304 || effectivePort === 4303)) {
    throw new Error(
      '격리 개발 모드(STOCK_DEV_DEMO_ONLY=1)에서는 운영 포트(4303/4304)로 프록시할 수 없습니다.',
    );
  }

  return parsed.origin;
}

export function buildViteUserConfig(env: NodeJS.ProcessEnv = process.env): UserConfig {
  const proxyTarget = resolveViteApiProxyTarget(env);
  const defaultWebPort = env.STOCK_DEV_DEMO_ONLY?.trim() === '1' ? 4323 : 4303;
  const rawWebPort = env.STOCK_DEV_WEB_PORT?.trim();
  const webPort = rawWebPort ? Number(rawWebPort) : defaultWebPort;

  return {
    plugins: [react()],
    server: {
      host: '127.0.0.1',
      port:
        Number.isInteger(webPort) && webPort >= 1 && webPort <= 65535
          ? webPort
          : defaultWebPort,
      strictPort: true,
      proxy: { '/api': proxyTarget },
      fs: {
        deny: [
          '.env',
          '.env.*',
          '*.{crt,pem,key,p12,pfx,cer,der}',
          '.npmrc',
          '.yarnrc.yml',
          '**/.git/**',
          '.secrets',
          '.secrets/**',
          '**/.secrets/**',
          '.local',
          '.local/**',
          '**/.local/**',
        ],
      },
    },
  };
}

export default defineConfig(buildViteUserConfig(process.env));
