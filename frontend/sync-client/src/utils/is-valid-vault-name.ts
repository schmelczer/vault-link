export function isValidVaultName(value: string): boolean {
    const name = value.trim();

    return (
        name !== "" &&
        name !== "." &&
        name !== ".." &&
        !/[/\\\p{Cc}\uFEFF]/u.test(value)
    );
}
