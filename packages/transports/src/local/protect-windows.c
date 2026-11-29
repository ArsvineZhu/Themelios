typedef struct { unsigned int length; unsigned char *bytes; } Blob;
int CryptProtectData(Blob *, const unsigned short *, Blob *, void *, void *, unsigned int, Blob *);
int CryptUnprotectData(Blob *, unsigned short **, Blob *, void *, void *, unsigned int, Blob *);
void *LocalFree(void *);
unsigned int GetLastError(void);

unsigned int control_protect(
    int seal, unsigned char *input, unsigned int length,
    unsigned char *output, unsigned int capacity, unsigned int *written
) {
    Blob source = { length, input };
    Blob result = { 0, 0 };
    int ok = seal
        ? CryptProtectData(&source, 0, 0, 0, 0, 1, &result)
        : CryptUnprotectData(&source, 0, 0, 0, 0, 1, &result);
    if (!ok) return GetLastError();
    unsigned int resultCode = result.length <= capacity ? 0 : 122;
    if (!resultCode) {
        for (unsigned int i = 0; i < result.length; ++i) output[i] = result.bytes[i];
        *written = result.length;
    }
    volatile unsigned char *clear = result.bytes;
    for (unsigned int i = 0; i < result.length; ++i) clear[i] = 0;
    LocalFree(result.bytes);
    return resultCode;
}
