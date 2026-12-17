/** Shared by the browser picker, the terminal and the local draft runner.
 * Only recognizable credentials can be caught. Users still review their selection. */
const keyFile = /^id_(?:rsa|dsa|ed25519|ecdsa)(?:[._-]|$)|\.(?:key|pem|p12|pfx|jks|env)(?:\.|$)/i;
const credentialFile = /^(?:auth|credentials?|secrets?|tokens?|application_default_credentials|kubeconfig)(?:\.(?:json|ya?ml|toml|txt|ini))?$/i;

export function containsCredential(text: string): boolean {
  return /comms_[uao]_[\w-]{32}|ci_[\w-]{43}|-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/.test(text);
}

export function credentialName(name: string): boolean {
  return keyFile.test(name) || credentialFile.test(name) || containsCredential(name);
}
