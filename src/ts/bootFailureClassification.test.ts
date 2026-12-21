import { describe, expect, it } from 'vitest'
import { bootFailureText, classifyBootFailure } from './bootFailureClassification'
import { languageEnglish } from 'src/lang/en'
import type { BootFailure } from './stores.svelte'

describe('classifyBootFailure', () => {
    it.each([
        'unsupported persistent schema version 17',
        'invalid-lww-schema',
        'invalid-message-hash-schema',
        'Server connection schema is incompatible',
        'device store is unavailable: Device schema is incompatible',
    ])('names a store another version wrote from its native code (%s)', (message) => {
        const restored = Object.assign(new Error(message), { code: 'schema-mismatch' })
        expect(classifyBootFailure(restored, 'persistent-storage')).toEqual({
            kind: 'schema-unsupported',
            message,
            stage: 'persistent-storage',
        })
        expect(classifyBootFailure({ code: 'schema-mismatch', message }, 'device-settings').kind).toBe('schema-unsupported')
        expect(classifyBootFailure(restored, 'plugins').kind).toBe('schema-unsupported')
    })

    it('does not guess a schema mismatch from the text of another failure', () => {
        expect(classifyBootFailure(
            { code: 'store-error', message: 'unsupported persistent schema version 17' },
            'persistent-database',
        ).kind).toBe('store-open')
        expect(classifyBootFailure(new Error('invalid-lww-schema'), 'plugins').kind).toBe('unknown')
    })

    it.each(['persistent-storage', 'store-upgrade', 'device-settings', 'persistent-database'] as const)(
        'treats a failure in the %s stage as a store that could not be opened',
        (stage) => {
            expect(classifyBootFailure(new Error('disk I/O error'), stage)).toEqual({
                kind: 'store-open',
                message: 'disk I/O error',
                stage,
            })
        },
    )

    it.each([undefined, 'startup', 'plugins', 'ui-state'] as const)(
        'falls back to an unknown failure for the %s stage',
        (stage) => {
            expect(classifyBootFailure(new Error('boom'), stage)).toEqual({
                kind: 'unknown',
                message: 'boom',
                stage,
            })
        },
    )

    it('names a start that lacked space to switch the database format, with the shortfall when known', () => {
        const failure = (shortfallBytes: unknown) => ({ code: 'upgrade-no-space', message: 'no space', shortfallBytes })
        expect(classifyBootFailure(failure(4096), 'persistent-storage')).toEqual({
            kind: 'upgrade-no-space', message: 'no space', stage: 'persistent-storage', shortfallBytes: 4096,
        })
        expect(classifyBootFailure(failure(null), 'persistent-storage').shortfallBytes).toBeNull()
        expect(classifyBootFailure(failure('4096'), 'persistent-storage').shortfallBytes).toBeNull()
    })

    it('names a format switch that failed apart from one another window kept out, in any stage', () => {
        expect(classifyBootFailure({ code: 'upgrade-failed', message: 'unfinished change' }, 'plugins')).toEqual({
            kind: 'upgrade-failed', message: 'unfinished change', stage: 'plugins',
        })
        expect(classifyBootFailure({ code: 'upgrade-busy', message: 'busy' }, 'plugins').kind).toBe('store-open')
        // A native refusal without a message reports its code.
        expect(classifyBootFailure({ code: 'library-operation-busy' }).message).toBe('library-operation-busy')
    })

    it('gives the panel text for each kind of failure', () => {
        const boot = languageEnglish.risuNest.boot
        const text = (failure: Omit<BootFailure, 'message'>) =>
            bootFailureText(boot, { message: 'synthetic', ...failure }, (bytes) => `${bytes} B`)
        expect([
            text({ kind: 'schema-unsupported' }),
            text({ kind: 'store-open' }),
            text({ kind: 'upgrade-no-space', shortfallBytes: 4096 }),
            text({ kind: 'upgrade-no-space', shortfallBytes: null }),
            text({ kind: 'upgrade-failed' }),
            text({ kind: 'unknown' }),
        ]).toEqual([
            boot.schemaUnsupported,
            boot.storeOpen,
            boot.upgradeNoSpace.replace('{0}', '4096 B'),
            boot.upgradeNoSpaceUnknown,
            boot.upgradeFailed,
            boot.unknown,
        ])
    })

    it('reads a message out of a raw string and a native rejection object', () => {
        expect(classifyBootFailure('disk I/O error')).toEqual({
            kind: 'unknown',
            message: 'disk I/O error',
            stage: undefined,
        })
        expect(classifyBootFailure({ code: 'store-error', message: 'disk I/O error' }, 'persistent-database')).toEqual({
            kind: 'store-open',
            message: 'disk I/O error',
            stage: 'persistent-database',
        })
        expect(classifyBootFailure(null, 'plugins')).toEqual({
            kind: 'unknown',
            message: 'null',
            stage: 'plugins',
        })
    })
})

