//! Onion keys, which a listener on an onion address needs.

use napi::bindgen_prelude::Buffer;
use napi_derive::napi;
use underneath::onion::{ClientKey, ClientPublicKey, KeyFileError, OnionKey};
use zeroize::Zeroize as _;

use crate::error::failure;

/// The failure for a key that cannot be read or made.
pub fn key_failure(error: impl std::fmt::Display) -> crate::error::Failure {
    crate::error::coded("ERR_UNDERNEATH_INVALID_KEY", error)
}

/// The failure for a key file or folder: the system's code, such as
/// `ENOENT` or `EACCES`, where it cannot be read, and
/// `ERR_UNDERNEATH_INVALID_KEY` where it holds no key, is too large to be
/// one, or is not private.
fn key_file_failure(error: KeyFileError) -> crate::error::Failure {
    let unreadable = matches!(
        &error,
        KeyFileError::Unreadable { kind, .. } if *kind != std::io::ErrorKind::InvalidData
    );
    let error = std::io::Error::from(error);
    if unreadable {
        failure(&error)
    } else {
        key_failure(error)
    }
}

/// The failure for a service folder: as [`key_file_failure`], except that
/// a folder that exists but lacks a file of the key holds no key.
fn service_dir_failure(error: KeyFileError, folder: &str) -> crate::error::Failure {
    match &error {
        KeyFileError::Unreadable { path, kind, .. }
            if *kind == std::io::ErrorKind::NotFound
                && path.as_path() != std::path::Path::new(folder) =>
        {
            key_failure(std::io::Error::from(error))
        }
        _ => key_file_failure(error),
    }
}

/// The key of an onion address. Its secret leaves the addon only into a
/// service folder, or through `export`.
#[napi]
pub struct NativeOnionKey {
    key: OnionKey,
}

impl NativeOnionKey {
    pub fn key(&self) -> &OnionKey {
        &self.key
    }

    /// Wraps a key the core made, such as one a session keeps.
    pub fn of(key: OnionKey) -> Self {
        Self { key }
    }
}

#[napi]
impl NativeOnionKey {
    /// Makes a new key, for a new onion address.
    #[napi(factory)]
    pub fn generate() -> napi::Result<Self> {
        Ok(Self {
            key: OnionKey::generate().map_err(key_failure)?,
        })
    }

    /// Reads the key of a C Tor `HiddenServiceDir`.
    #[napi(factory)]
    pub fn read_service_dir(path: String) -> napi::Result<Self> {
        Ok(Self {
            key: OnionKey::read_service_dir(&path)
                .map_err(|error| service_dir_failure(error, &path))?,
        })
    }

    /// Reads the key in the file at `path`, C Tor's
    /// `hs_ed25519_secret_key` on its own.
    #[napi(factory)]
    pub fn read_file(path: String) -> napi::Result<Self> {
        Ok(Self {
            key: OnionKey::read_file(&path).map_err(key_file_failure)?,
        })
    }

    /// Makes the key from its secret: 32 bytes are an ed25519 seed, 64 the
    /// expanded secret key in the form C Tor keeps it. The bytes passed are
    /// cleared once the key is made.
    #[napi(factory)]
    pub fn from_secret(mut secret: Buffer) -> napi::Result<Self> {
        let key = match secret.len() {
            32 => {
                let mut seed = [0; 32];
                seed.copy_from_slice(&secret);
                let key = OnionKey::from_seed(&mut seed);
                seed.zeroize();
                key
            }
            64 => {
                let mut expanded = [0; 64];
                expanded.copy_from_slice(&secret);
                let key = OnionKey::from_expanded(&mut expanded);
                expanded.zeroize();
                key
            }
            _ => {
                return Err(crate::error::invalid(
                    "an onion key's secret is 32 bytes (a seed) or 64 (expanded)",
                ));
            }
        };
        secret.as_mut().zeroize();
        Ok(Self {
            key: key.map_err(key_failure)?,
        })
    }

    /// Returns the expanded secret key, in the form C Tor keeps it, for the
    /// application's own store.
    #[napi]
    pub fn export(&self) -> Buffer {
        let mut expanded = self.key.to_expanded();
        let exported = Buffer::from(expanded.to_vec());
        expanded.zeroize();
        exported
    }

    /// Writes the key as a C Tor `HiddenServiceDir`.
    #[napi]
    pub fn write_service_dir(&self, path: String) -> napi::Result<()> {
        self.key.write_service_dir(&path).map_err(|e| failure(&e))
    }

    /// The onion address, with `.onion`.
    #[napi(getter)]
    pub fn address(&self) -> String {
        self.key.address().to_owned()
    }

    /// The public keys of the clients the address admits, 32 bytes each,
    /// such as those of the service folder the key was read from; empty
    /// when it admits any client.
    #[napi(getter)]
    pub fn clients(&self) -> Vec<Buffer> {
        self.key
            .clients()
            .iter()
            .map(|client| Buffer::from(client.to_bytes().to_vec()))
            .collect()
    }
}

/// The key of a client of one onion service that requires client
/// authorization. Its secret never leaves the addon except into a file or
/// through `export`.
#[napi]
pub struct NativeClientKey {
    key: ClientKey,
}

impl NativeClientKey {
    pub fn key(&self) -> &ClientKey {
        &self.key
    }
}

#[napi]
impl NativeClientKey {
    /// Makes a new key for the onion service at `address`.
    #[napi(factory)]
    pub fn generate(address: String) -> napi::Result<Self> {
        Ok(Self {
            key: ClientKey::generate(&address).map_err(key_failure)?,
        })
    }

    /// Makes the key for `address` from its 32-byte x25519 secret. The bytes
    /// passed are cleared once the key is made.
    #[napi(factory)]
    pub fn from_secret(address: String, mut secret: Buffer) -> napi::Result<Self> {
        if secret.len() != 32 {
            return Err(crate::error::invalid("a client key's secret is 32 bytes"));
        }
        let mut bytes = [0; 32];
        bytes.copy_from_slice(&secret);
        secret.as_mut().zeroize();
        let key = ClientKey::from_bytes(&address, &mut bytes);
        bytes.zeroize();
        Ok(Self {
            key: key.map_err(key_failure)?,
        })
    }

    /// Reads the key in the file at `path`, as C Tor reads each file of its
    /// `ClientOnionAuthDir`.
    #[napi(factory)]
    pub fn read_file(path: String) -> napi::Result<Self> {
        Ok(Self {
            key: ClientKey::read_file(&path).map_err(key_file_failure)?,
        })
    }

    /// Reads every key in the folder at `path`, as C Tor reads its
    /// `ClientOnionAuthDir`.
    #[napi]
    pub fn read_dir(path: String) -> napi::Result<Vec<NativeClientKey>> {
        Ok(ClientKey::read_dir(&path)
            .map_err(key_file_failure)?
            .into_iter()
            .map(|key| Self { key })
            .collect())
    }

    /// Returns the key's 32-byte secret, for the application's own store.
    #[napi]
    pub fn export(&self) -> Buffer {
        let mut secret = self.key.to_bytes();
        let exported = Buffer::from(secret.to_vec());
        secret.zeroize();
        exported
    }

    /// Writes the key to a new file at `path`, as C Tor keeps one in a
    /// `ClientOnionAuthDir`.
    #[napi]
    pub fn write_file(&self, path: String) -> napi::Result<()> {
        self.key.write_file(&path).map_err(|e| failure(&e))
    }

    /// The address of the onion service the key is for, with `.onion`.
    #[napi(getter)]
    pub fn address(&self) -> String {
        self.key.address().to_owned()
    }

    /// The key's public half, 32 bytes.
    #[napi(getter)]
    pub fn public_key(&self) -> Buffer {
        Buffer::from(self.key.public_key().to_bytes().to_vec())
    }
}

/// Returns the 32 bytes of a client's public key, from a `Buffer` the
/// TypeScript layer checked.
pub fn public_key_of(bytes: &[u8]) -> napi::Result<ClientPublicKey> {
    let bytes: [u8; 32] = bytes
        .try_into()
        .map_err(|_| crate::error::invalid("a client's public key is 32 bytes"))?;
    Ok(ClientPublicKey::from_bytes(bytes))
}

/// Reads a client's public key from its text, `descriptor:x25519:<key>`.
#[napi]
pub fn parse_client_public_key(text: String) -> napi::Result<Buffer> {
    let key = ClientPublicKey::parse(&text).map_err(key_failure)?;
    Ok(Buffer::from(key.to_bytes().to_vec()))
}

/// Writes a client's public key as text, `descriptor:x25519:<key>`.
#[napi]
pub fn format_client_public_key(bytes: Buffer) -> napi::Result<String> {
    Ok(public_key_of(&bytes)?.to_string())
}

/// Reads the public key in the file at `path`.
#[napi]
pub fn read_client_public_key(path: String) -> napi::Result<Buffer> {
    let key = ClientPublicKey::read_file(&path).map_err(key_file_failure)?;
    Ok(Buffer::from(key.to_bytes().to_vec()))
}

/// Reads the public keys in the folder at `path`, as C Tor reads its
/// `authorized_clients`.
#[napi]
pub fn read_client_public_keys(path: String) -> napi::Result<Vec<Buffer>> {
    Ok(ClientPublicKey::read_dir(&path)
        .map_err(key_file_failure)?
        .into_iter()
        .map(|key| Buffer::from(key.to_bytes().to_vec()))
        .collect())
}

/// Writes a client's public key to a new file at `path`, as C Tor's
/// `authorized_clients` folder holds one.
#[napi]
pub fn write_client_public_key(bytes: Buffer, path: String) -> napi::Result<()> {
    public_key_of(&bytes)?
        .write_file(&path)
        .map_err(|e| failure(&e))
}

/// Whether `host` is a valid onion address, or a name under one.
#[napi]
pub fn is_onion_address(host: String) -> bool {
    underneath::names::is_onion_address(&host)
}

/// The onion address of the ed25519 public key `public`, with `.onion`.
#[napi]
pub fn address_of_public_key(public: Buffer) -> napi::Result<String> {
    let public: [u8; 32] = public
        .as_ref()
        .try_into()
        .map_err(|_| crate::error::invalid("a public key is 32 bytes"))?;
    underneath::onion::address_of_public_key(&public).map_err(key_failure)
}
