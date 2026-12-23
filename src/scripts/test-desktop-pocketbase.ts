/**
 * Verify that the real SDK's desktop login cannot fetch an unverified URL.
 * Run: npx tsx src/scripts/test-desktop-pocketbase.ts
 */
import assert from 'node:assert/strict';

async function main() {
    let nativePort: number | null = null;
    let ipcDenied = false;
    const storage = new Map([['PB_CUSTOM_URL', 'http://127.0.0.1:8090']]);
    const userAgent = { userAgent: 'Mozilla/5.0 (Windows NT 10.0)' };
    Object.defineProperty(globalThis, 'localStorage', { value: {
        getItem: (key: string) => storage.get(key) ?? null,
    } });
    Object.defineProperty(globalThis, 'window', { value: {
        navigator: userAgent,
        location: new URL('http://127.0.0.1:3210/login'),
        __TAURI_INTERNALS__: {
            invoke: async (command: string) => {
                assert.equal(command, 'get_pocketbase_status');
                if (ipcDenied) throw new Error('IPC denied');
                return { managed: true, port: nativePort };
            },
        },
    } });

    const calls: { url: string; options?: RequestInit }[] = [];
    globalThis.fetch = async (url, options) => {
        calls.push({ url: String(url), options });
        return new Response(JSON.stringify({ message: 'Test response' }), {
            status: 400,
            headers: { 'Content-Type': 'application/json' },
        });
    };

    process.env.NEXT_PUBLIC_POCKETBASE_URL = 'http://127.0.0.1:8090';
    const { autoDiscoverPocketBase, getPocketBaseUrl, pb, resolveTenantPocketBase, setPocketBaseUrl } =
        await import('../lib/pocketbase');
    const login = () => pb.collection('users').authWithPassword('test@example.test', 'synthetic');
    ipcDenied = true;
    await assert.rejects(() => autoDiscoverPocketBase(), /bundled database is unavailable/);
    await assert.rejects(login);
    assert.equal(calls.length, 0, 'denied IPC must result in no HTTP request');

    ipcDenied = false;
    nativePort = 49157;
    assert.equal(await resolveTenantPocketBase('test@example.test'), 'http://127.0.0.1:49157');
    assert.equal(setPocketBaseUrl('http://127.0.0.1:8090'), 'http://127.0.0.1:49157');
    await assert.rejects(login, { status: 400 });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'http://127.0.0.1:49157/api/collections/users/auth-with-password');
    assert.equal(calls[0].options?.redirect, 'error');

    nativePort = null;
    await assert.rejects(login);
    assert.equal(calls.length, 1, 'a stopped child must block requests to the previous endpoint');

    userAgent.userAgent = 'Mozilla/5.0 (Linux; Android 14)';
    assert.equal(getPocketBaseUrl(), 'http://127.0.0.1:8090');
    console.log('Desktop PocketBase credential routing passed');
}

main().catch((error: unknown) => {
    console.error(error);
    process.exitCode = 1;
});
