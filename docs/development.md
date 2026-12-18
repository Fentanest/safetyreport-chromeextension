# 개발 및 빌드 안내

이 문서는 확장을 만들고 검증하는 사람을 위한 안내입니다. 사용하시는 분은 [README](../README.md)를 보세요. 아래 내용은 문서 개편 전 `README.md`에 있던 개발·빌드·검증·운영 절차를 그대로 옮겨 보존한 것입니다.

## 개발 및 검증

Node.js 22 이상에서 `npm ci && npm test && npm run build`. `build/`가 unpacked 확장 디렉터리입니다. 확장은 클라우드 전용이므로 릴리스 빌드에는 커뮤니티 서버의 **공개** URL·publishable key가 필요합니다. 기존 프로젝트의 값을 `SR_SUPABASE_URL`, `SR_SUPABASE_PUBLISHABLE_KEY`에 지정합니다. service_role 키나 Kakao secret을 넣지 않습니다.

GitHub Actions는 저장소 Variables `LOCAL_SUPABASE_URL`, `LOCAL_SUPABASE_PUBLISHABLE_KEY`(다른 레포와 같은 이름)를 빌드 환경의 `SR_SUPABASE_URL`, `SR_SUPABASE_PUBLISHABLE_KEY`로 주입합니다. Actions의 ZIP에는 이 공개 설정이 포함되므로 사용자가 옵션에 입력할 필요가 없습니다. 로컬 빌드는 해당 환경변수를 별도로 지정해야 하며 GitHub Variables를 자동으로 가져오지 않습니다.

### GitHub 빌드·릴리스

`.github/workflows/build.yml`은 Actions의 **Build & Release Chrome extension → Run workflow**에서 `dev` 또는 `main`을 선택해 수동으로만 실행합니다. push로는 실행하지 않습니다. Actions에서 수동 실행하려면 workflow 파일이 기본 브랜치에도 있어야 합니다. Linux x64 전용 러너의 라벨은 `self-hosted`, `Linux`, `X64`, `235`입니다. 러너 서비스는 직접 실행하며 이 workflow는 서비스를 설치하거나 시작하지 않습니다. Node 24 기반 Actions를 실행할 수 있는 최신 러너, `zip`·`unzip`, Chromium 실행용 Linux 라이브러리가 필요합니다. Node.js 22와 테스트용 Chromium은 workflow에서 준비하며 `sudo`로 시스템 패키지를 설치하지 않습니다.

`VERSION`을 정본으로 읽어 `build/manifest.json` 버전, `v<VERSION>` 릴리스 태그, `safetyreport-extension-<VERSION>.zip` 파일명을 맞춥니다. `python3 set_version.py <버전>`으로 소스 manifest와 함께 갱신할 수도 있습니다. 두 브랜치 모두 테스트·계약 검사와 공개 설정을 포함한 빌드·패키징을 실행합니다. `dev`는 ZIP을 artifact에만 업로드하고 태그·Release를 생성하지 않습니다. `main`은 검증된 artifact를 내려받아 해당 실행 커밋에 `v<VERSION>` 태그와 GitHub Release를 생성하고 ZIP을 첨부합니다. 릴리스 본문은 기존 버전·커밋·ZIP 설치 안내 머리말에 빈 줄과 `docs/releases/v<VERSION>.md`의 내용을 그대로 이어 붙입니다(`Full Changelog` 포함, 자동 생성 노트 없음). 파일이 없으면 `::error::`로 경로를 안내하고 Release 생성 전에 실패하며, 릴리스를 만들지 않는 dev 빌드는 이 파일을 요구하지 않습니다. ZIP을 풀어 `manifest.json`이 있는 폴더를 로드하세요. GitHub의 자동 **Source code** ZIP에는 빌드 결과가 없습니다.

두 브랜치의 artifact는 `safetyreport-extension-<브랜치>-<VERSION>-<실행 ID>-<재실행 번호>` 이름으로 **1일** 보관합니다. 이 보관 기간은 Actions artifact에 적용하며 GitHub Release의 첨부 ZIP은 유지됩니다.

두 브랜치의 빌드에는 두 Supabase Variables가 모두 필요하며 없으면 중단합니다. `main`은 기존 버전 태그가 다른 커밋을 가리키면 릴리스하지 않으므로 코드가 바뀌면 `VERSION`을 올려야 합니다. 같은 커밋의 재실행은 해당 릴리스에 ZIP을 다시 첨부할 수 있습니다. `dev`는 기존 릴리스 태그와 관계없이 빌드합니다. 같은 브랜치의 실행은 직렬로 처리하고 실행 중인 작업을 취소하지 않습니다. 빌드 작업은 읽기 권한만 사용하며 main 릴리스 작업에만 `contents: write`를 부여합니다. GitHub Release는 Chrome 웹 스토어 제출과 별개입니다.

`npm run test:contracts`는 map 정본 my-reports 사본의 MANIFEST와 테스트 벡터를 검사합니다. 정본 사본을 임의로 수정하지 않습니다. my-reports 갱신은 map의 `scripts/integration/sync_contract_copy.py --contract my-reports --to <확장 레포>`를 사용합니다. (1.3.0에서 예전 서버 호환 계약 사본은 삭제했습니다.)

실제 Chromium 설치 검증은 공개 설정으로 빌드한 뒤 unpacked 확장을 지원하는 실행 파일을 `SR_CHROMIUM_PATH`에 지정해 `npm run test:backend-browser`와 `npm run test:action-popup`을 실행합니다. 전자는 1.2.6이 남긴 저장소 상태(예전 서버 설정만 남은 경우·혼합·클라우드만·로그아웃)를 시드하고 브라우저를 재시작해, 실제 worker가 정리하고 예전 서버 주소로 요청을 한 번도 보내지 않는지 검사합니다. 테스트 사본 manifest는 그 mock origin을 `host_permissions`에 넣으므로 optional 권한 반납은 이 검사가 아니라 `tests/selfhost-removal.test.mjs`의 worker 시험이 확인합니다. 카카오 인증·운영 서버·로그인 세션이 필요한 실제 데이터 화면 검증은 별도입니다. 결과와 화면 캡처는 `artifacts/backend-browser/`, 검증 기록은 `CHANGELOG.md`에 남깁니다. OS Alt-Tab 자체는 headless 검증에 포함되지 않습니다.

Supabase 통신의 필수 `host_permissions`는 빌드 시 지정한 프로젝트의 HTTPS origin 하나로 자동 설정됩니다. 안전신문고 패널의 정적 주입은 `content_scripts.matches`에서 `http://www.safetyreport.go.kr/*`, `https://www.safetyreport.go.kr/*`와 `www`가 없는 `http://safetyreport.go.kr/*`, `https://safetyreport.go.kr/*`(실제 사이트가 두 주소를 리다이렉트 없이 동일하게 서빙합니다) 네 주소에만 허용하고, Shadow DOM 스타일 리소스도 같은 범위에 공개합니다. background의 메시지 검증 역시 이 정확한 호스트들의 최상위 페이지와 확장 ID만 허용합니다. 안전신문고 API를 background가 호출하거나 쿠키를 읽는 권한은 추가하지 않습니다. 1.3.0부터 optional host 권한(`http://*/*`, `https://*/*`)과 `alarms`, optional `notifications`가 없습니다. 최종 manifest의 권한은 `storage`·`identity`·`clipboardWrite`와 위 host 권한뿐이며 CSP를 완화하지 않습니다. 빌드 테스트가 ZIP의 manifest로 이를 검증합니다.

클라우드 운영 적용 절차는 map `docs/integration/chromeextension/REPORT.md` §6을 따릅니다. 확장 ID의 `chrome.identity.getRedirectURL('supabase-auth')`를 기존 Supabase Auth Redirect URLs에 추가하고 기존 모바일·지도 URL은 유지합니다. Origin allowlist와 OAuth Redirect URL은 서로 다른 설정입니다. 이 저장소의 로컬 빌드·테스트는 운영 배포나 스토어 제출을 뜻하지 않습니다.

## 개인정보

Supabase access/refresh token은 `TRUSTED_CONTEXTS`로 제한한 `storage.local`에 보관합니다. content script에는 비밀키를 보내지 않고 worker가 목적지를 결정합니다. 카카오 실명은 저장·표시하지 않고, 계정 ID(UUID)는 신뢰된 팝업·옵션 화면에만 전달하며 안전신문고 페이지 컨텍스트에는 전달하지 않습니다. DTO allowlist의 조회 결과만 전달합니다. 캐시는 worker 메모리에서 최대 60초·50개 키를 사용합니다. 검색어는 POST 본문으로 전송합니다. 자세한 내용은 [개인정보 안내](extension-privacy.md)를 참고하세요.
