//! Windows Credential Manager wrapper for storing the Gemini API key securely.
//!
//! Secrets are stored exclusively via the OS keyring (`keyring` crate with the
//! `windows-native` backend) and are never written to plaintext files or logs.

use anyhow::{anyhow, bail, Context, Result};
use keyring::Entry;

use crate::models::ApiKeyStatus;

const KEYRING_SERVICE: &str = "meeting-notes-app";
const KEYRING_USERNAME: &str = "gemini_api_key";

fn credential_entry() -> Result<Entry> {
    Entry::new(KEYRING_SERVICE, KEYRING_USERNAME)
        .context("failed to access Windows Credential Manager entry")
}

fn mask_api_key(secret: &str) -> String {
    let chars: Vec<char> = secret.trim().chars().collect();
    if chars.len() >= 10 {
        let prefix: String = chars.iter().take(4).collect();
        let suffix: String = chars[chars.len() - 4..].iter().collect();
        format!("{prefix}...{suffix}")
    } else if chars.len() >= 5 {
        let prefix: String = chars.iter().take(2).collect();
        let suffix: String = chars[chars.len() - 2..].iter().collect();
        format!("{prefix}...{suffix}")
    } else {
        "****".to_string()
    }
}

/// Saves the Gemini API key in Windows Credential Manager and returns its masked status.
pub fn save_gemini_api_key(key: &str) -> Result<ApiKeyStatus> {
    let trimmed = key.trim();
    if trimmed.is_empty() {
        bail!("Gemini API key cannot be empty");
    }

    let entry = credential_entry()?;
    entry.set_password(trimmed).map_err(|err| {
        anyhow!("failed to save Gemini API key to Windows Credential Manager: {err}")
    })?;

    Ok(ApiKeyStatus {
        configured: true,
        masked_hint: Some(mask_api_key(trimmed)),
    })
}

/// Retrieves the raw Gemini API key for internal backend HTTP requests.
/// Returns `Ok(None)` when no key is currently stored.
pub fn get_gemini_api_key() -> Result<Option<String>> {
    let entry = credential_entry()?;
    match entry.get_password() {
        Ok(secret) => {
            let trimmed = secret.trim();
            if trimmed.is_empty() {
                Ok(None)
            } else {
                Ok(Some(trimmed.to_string()))
            }
        }
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(err) => Err(anyhow!(
            "failed to read Gemini API key from Windows Credential Manager: {err}"
        )),
    }
}

/// Returns whether a Gemini API key is configured along with a non-sensitive masked hint.
/// Never returns the raw secret.
pub fn get_api_key_status() -> Result<ApiKeyStatus> {
    match get_gemini_api_key()? {
        Some(secret) => Ok(ApiKeyStatus {
            configured: true,
            masked_hint: Some(mask_api_key(&secret)),
        }),
        None => Ok(ApiKeyStatus {
            configured: false,
            masked_hint: None,
        }),
    }
}

/// Deletes the stored Gemini API key from Windows Credential Manager (idempotent).
pub fn delete_gemini_api_key() -> Result<ApiKeyStatus> {
    let entry = credential_entry()?;
    match entry.delete_credential() {
        Ok(()) | Err(keyring::Error::NoEntry) => Ok(ApiKeyStatus {
            configured: false,
            masked_hint: None,
        }),
        Err(err) => Err(anyhow!(
            "failed to delete Gemini API key from Windows Credential Manager: {err}"
        )),
    }
}

#[cfg(test)]
mod tests {
    use super::mask_api_key;

    #[test]
    fn mask_api_key_hides_middle_characters() {
        assert_eq!(mask_api_key("AIzaSyD1234567890x9Qf"), "AIza...x9Qf");
        assert_eq!(mask_api_key("  AIzaSyD1234567890x9Qf  "), "AIza...x9Qf");
        assert_eq!(mask_api_key("1234567"), "12...67");
        assert_eq!(mask_api_key("abcd"), "****");
        assert_eq!(mask_api_key(""), "****");
    }
}
