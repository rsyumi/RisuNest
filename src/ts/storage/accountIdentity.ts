/** The account id inside a legacy token, which RisuRealm shows as the creator of a card. */
export function legacyTokenAccountId(token: string | null | undefined): string | undefined {
    return token?.split('-')[1]
}

/** The account service names one account by its id and, in a legacy token, by the token's second part. */
export function isSameAccount(
    account: { id?: string; token?: string } | null | undefined,
    id: string | null | undefined,
): boolean {
    return !!account && !!id && (account.id === id || legacyTokenAccountId(account.token) === id)
}
