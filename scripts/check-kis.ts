import { KisClient } from '../server/kis.ts';
const kis = KisClient.fromEnvironment();
try {
  const result = await kis.balance();
  console.log(JSON.stringify({ connected: result.connected, mode: result.mode, checkedAt: result.checkedAt, positionCount: result.balance?.positions.length, message: result.message }));
} catch (error) {
  console.log(JSON.stringify({ connected: false, mode: 'paper', message: error instanceof Error ? error.message : '연결 실패' })); process.exitCode = 1;
} finally {
  kis.close();
}
