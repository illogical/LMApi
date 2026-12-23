import { describe, it, expect, vi, afterEach } from 'vitest';
import { ChatCompletionService } from '../../src/services/ChatCompletionService';

const server = {
    config: { name: 'test-server', baseUrl: 'http://test-server:11434' },
} as any;

const chunk = (content: string) =>
    JSON.stringify({
        id: 'chatcmpl-1',
        object: 'chat.completion.chunk',
        model: 'm',
        choices: [{ index: 0, delta: { role: 'assistant', content }, finish_reason: null }],
    });

/** A fetch Response whose body streams the given SSE text in one piece. */
function sseResponse(text: string): Response {
    return new Response(new Blob([text]).stream(), {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
    });
}

function fakeClientRes() {
    const writes: string[] = [];
    return {
        writes,
        setHeader: vi.fn(),
        write: vi.fn((s: string) => { writes.push(s); return true; }),
        end: vi.fn(),
    };
}

describe('ChatCompletionService streaming', () => {
    afterEach(() => vi.restoreAllMocks());

    it('forwards upstream [DONE] exactly once', async () => {
        const upstream = `data: ${chunk('Hello')}\n\ndata: ${chunk(' world')}\n\ndata: [DONE]\n\n`;
        vi.spyOn(globalThis, 'fetch').mockResolvedValue(sseResponse(upstream));
        const res = fakeClientRes();

        const result = await ChatCompletionService.sendToServer(
            server,
            { model: 'm', messages: [{ role: 'user', content: 'hi' }], stream: true } as any,
            res as any,
        );

        expect(res.writes.filter(w => w === 'data: [DONE]\n\n')).toHaveLength(1);
        expect(res.writes[res.writes.length - 1]).toBe('data: [DONE]\n\n');
        expect(res.end).toHaveBeenCalledOnce();
        expect(result.choices[0].message.content).toBe('Hello world');
    });

    it('still sends [DONE] when upstream omits it', async () => {
        const upstream = `data: ${chunk('Hi')}\n\n`;
        vi.spyOn(globalThis, 'fetch').mockResolvedValue(sseResponse(upstream));
        const res = fakeClientRes();

        await ChatCompletionService.sendToServer(
            server,
            { model: 'm', messages: [{ role: 'user', content: 'hi' }], stream: true } as any,
            res as any,
        );

        expect(res.writes.filter(w => w === 'data: [DONE]\n\n')).toHaveLength(1);
    });
});
