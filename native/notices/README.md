# Notices of crates that ship no licence file

A crate whose licence asks that its copyright notice go with every copy,
such as MIT, but whose published package has no licence file, has its
notice here, taken from its source repository at the published version:

| File                 | Crate          | Taken from                                                  |
| -------------------- | -------------- | ----------------------------------------------------------- |
| `napi.txt`           | napi           | `LICENSE` of napi-rs/napi-rs at 3aec61f                     |
| `napi-sys.txt`       | napi-sys       | `LICENSE` of napi-rs/napi-rs at d9cb526                     |
| `cookie-factory.txt` | cookie-factory | `LICENSES/MIT.txt` of rust-bakery/cookie-factory at d36b805 |
| `void.txt`           | void           | `LICENSE-MIT` of reem/rust-void                             |

`scripts/licences.ts` writes each into the licences of the platform
packages whose addon holds the crate, and fails on such a crate with no
file here.
