#include <windows.h>
#include <bcrypt.h>
#include <wincrypt.h>
#include <mscat.h>
#include <softpub.h>
#include <wintrust.h>

#include <cstdio>
#include <cwctype>
#include <string>
#include <utility>

namespace {
struct ReadFileHandle {
  HANDLE handle;
  ~ReadFileHandle() {
    if (handle != INVALID_HANDLE_VALUE) CloseHandle(handle);
  }
};

struct TrustState {
  GUID policy = WINTRUST_ACTION_GENERIC_VERIFY_V2;
  WINTRUST_DATA data{};

  TrustState() {
    data.cbStruct = sizeof(data);
    data.dwUIChoice = WTD_UI_NONE;
    data.dwStateAction = WTD_STATEACTION_VERIFY;
    // 只关闭 UI；保留 Windows Authenticode 的默认信任、吊销和时间戳策略。
  }

  LONG verify() { return WinVerifyTrust(reinterpret_cast<HWND>(INVALID_HANDLE_VALUE), &policy, &data); }

  ~TrustState() {
    data.dwStateAction = WTD_STATEACTION_CLOSE;
    verify();
  }
};

bool definitiveRejection(LONG status) {
  // 只有确定的策略拒绝才丢弃候选。提供程序错误、吊销查询失败等保留重试机会。
  switch (status) {
    case TRUST_E_NOSIGNATURE:
    case TRUST_E_BAD_DIGEST:
    case TRUST_E_CERT_SIGNATURE:
    case TRUST_E_EXPLICIT_DISTRUST:
    case CERT_E_REVOKED:
    case CERT_E_EXPIRED:
    case CERT_E_UNTRUSTEDROOT:
    case CERT_E_WRONG_USAGE:
      return true;
    default:
      return false;
  }
}

std::wstring primarySubject(HANDLE state) {
  if (!state) return {};
  auto* provider = WTHelperProvDataFromStateData(state);
  if (!provider) return {};
  // 必须取本次信任验证使用的主签名者证书，不能从 EXE 另读证书或使用时间戳签名者。
  auto* signer = WTHelperGetProvSignerFromChain(provider, 0, FALSE, 0);
  if (!signer || signer->dwError != ERROR_SUCCESS) return {};
  auto* certificate = WTHelperGetProvCertFromChain(signer, 0);
  if (!certificate || !certificate->pCert || !certificate->pCert->pCertInfo) return {};

  auto* subject = &certificate->pCert->pCertInfo->Subject;
  constexpr DWORD format = CERT_X500_NAME_STR | CERT_NAME_STR_REVERSE_FLAG;
  const DWORD length = CertNameToStrW(X509_ASN_ENCODING, subject, format, nullptr, 0);
  if (length <= 1) return {};
  std::wstring name(length, L'\0');
  if (CertNameToStrW(X509_ASN_ENCODING, subject, format, name.data(), length) != length)
    return {};
  name.pop_back();
  for (wchar_t character : name) {
    if (character != L'\0' && !std::iswspace(character)) return name;
  }
  return {};
}

struct Verification {
  LONG code;
  std::wstring subject;
};

Verification verifyTrust(TrustState& state) {
  const LONG status = state.verify();
  if (status != ERROR_SUCCESS) return {status, {}};
  auto subject = primarySubject(state.data.hWVTStateData);
  if (subject.empty()) return {CRYPT_E_NOT_FOUND, {}};
  return {ERROR_SUCCESS, std::move(subject)};
}

LONG lastFailure() {
  const DWORD error = GetLastError();
  return error ? HRESULT_FROM_WIN32(error) : E_FAIL;
}

struct CatalogSearch {
  HCATADMIN admin = nullptr;
  HCATINFO catalog = nullptr;
  ~CatalogSearch() {
    if (catalog) CryptCATAdminReleaseCatalogContext(admin, catalog, 0);
    if (admin) CryptCATAdminReleaseContext(admin, 0);
  }
};

Verification verifyCatalogs(const wchar_t* path, HANDLE file, const wchar_t* algorithm) {
  CatalogSearch search;
  if (!CryptCATAdminAcquireContext2(&search.admin, nullptr, algorithm, nullptr, 0))
    return {lastFailure(), {}};
  BYTE hash[32]{};
  DWORD length = sizeof(hash);
  LARGE_INTEGER start{};
  if (!SetFilePointerEx(file, start, nullptr, FILE_BEGIN) ||
      !CryptCATAdminCalcHashFromFileHandle2(search.admin, file, &length, hash, 0))
    return {lastFailure(), {}};

  constexpr wchar_t hex[] = L"0123456789ABCDEF";
  std::wstring tag;
  for (DWORD i = 0; i < length; ++i) {
    tag += hex[hash[i] >> 4];
    tag += hex[hash[i] & 15];
  }
  Verification result{TRUST_E_NOSIGNATURE, {}};
  for (;;) {
    SetLastError(ERROR_SUCCESS);
    search.catalog = CryptCATAdminEnumCatalogFromHash(search.admin, hash, length, 0, &search.catalog);
    if (!search.catalog) {
      const DWORD error = GetLastError();
      if (error != ERROR_SUCCESS && error != ERROR_NOT_FOUND && error != ERROR_NO_MORE_ITEMS)
        return {HRESULT_FROM_WIN32(error), {}};
      return result;
    }
    CATALOG_INFO catalog{};
    catalog.cbStruct = sizeof(catalog);
    if (!CryptCATCatalogInfoFromContext(search.catalog, &catalog, 0)) return {lastFailure(), {}};
    WINTRUST_CATALOG_INFO input{};
    input.cbStruct = sizeof(input);
    input.pcwszCatalogFilePath = catalog.wszCatalogFile;
    input.pcwszMemberTag = tag.c_str();
    input.pcwszMemberFilePath = path;
    input.hMemberFile = file;
    input.pbCalculatedFileHash = hash;
    input.cbCalculatedFileHash = length;
    input.hCatAdmin = search.admin;
    TrustState state;
    state.data.dwUnionChoice = WTD_CHOICE_CATALOG;
    state.data.pCatalog = &input;
    auto attempt = verifyTrust(state);
    if (!attempt.code) return attempt;
    if (definitiveRejection(result.code) && attempt.code != TRUST_E_NOSIGNATURE)
      result.code = attempt.code;
  }
}

Verification verifyEmbedded(const wchar_t* path, HANDLE file) {
  WINTRUST_FILE_INFO input{};
  input.cbStruct = sizeof(input);
  input.pcwszFilePath = path;
  input.hFile = file;
  TrustState state;
  state.data.dwUnionChoice = WTD_CHOICE_FILE;
  state.data.pFile = &input;
  return verifyTrust(state);
}

bool appendJsonSubject(std::string& json, const std::wstring& subject) {
  const auto size = static_cast<int>(subject.size());
  const int length = WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, subject.data(), size,
                                         nullptr, 0, nullptr, nullptr);
  if (length <= 0) return false;
  std::string utf8(length, '\0');
  if (WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, subject.data(), size,
                          utf8.data(), length, nullptr, nullptr) != length)
    return false;

  constexpr char hex[] = "0123456789abcdef";
  for (unsigned char character : utf8) {
    if (character < 0x20) {
      json += "\\u00";
      json += hex[character >> 4];
      json += hex[character & 15];
    } else {
      if (character == '\\' || character == '"') json += '\\';
      json += static_cast<char>(character);
    }
  }
  return true;
}

int writeResult(const std::string& json) {
  return std::fwrite(json.data(), 1, json.size(), stdout) == json.size() && std::fflush(stdout) == 0
             ? 0
             : 1;
}

int writeFailure(const char* result, LONG code) {
  return writeResult(std::string("{\"result\":\"") + result + "\",\"code\":" +
                     std::to_string(static_cast<DWORD>(code)) + "}\n");
}

int verifyFile(const wchar_t* path) {
  const ReadFileHandle file{CreateFileW(path, GENERIC_READ, FILE_SHARE_READ, nullptr,
                                        OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr)};
  if (file.handle == INVALID_HANDLE_VALUE) return writeFailure("unavailable", lastFailure());

  auto result = verifyEmbedded(path, file.handle);
  // WTD_CHOICE_FILE 不查系统目录签名。仅在没有内嵌签名时查注册的目录，不覆盖内嵌签名的拒绝。
  if (result.code == TRUST_E_NOSIGNATURE) {
    result = verifyCatalogs(path, file.handle, BCRYPT_SHA256_ALGORITHM);
    if (result.code != ERROR_SUCCESS) {
      auto legacy = verifyCatalogs(path, file.handle, BCRYPT_SHA1_ALGORITHM);
      if (legacy.code == ERROR_SUCCESS ||
          (definitiveRejection(result.code) && legacy.code != TRUST_E_NOSIGNATURE))
        result = std::move(legacy);
    }
  }
  if (result.code != ERROR_SUCCESS)
    return writeFailure(definitiveRejection(result.code) ? "invalid" : "unavailable", result.code);

  std::string json = "{\"result\":\"valid\",\"subject\":\"";
  if (!appendJsonSubject(json, result.subject)) return 1;
  return writeResult(json + "\"}\n");
}
}  // namespace

int wmain(int argc, wchar_t** argv) {
  if (argc != 2 || !argv[1][0]) return 1;
  try {
    return verifyFile(argv[1]);
  } catch (...) {
    return 1;
  }
}
