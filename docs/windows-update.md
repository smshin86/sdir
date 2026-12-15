# Windows 자동 업데이트

설치형 SDIR은 [SDIR 배포 저장소](https://github.com/smshin86/sdir-releases/releases)에서 새 버전을 확인합니다. 설정에서 즉시 확인하거나 자동 확인을 끌 수 있습니다. 다운로드와 검증이 끝나면 **설치하고 다시 시작**을 실행합니다. 설정 저장에 실패하거나 파일 작업이 진행 중이면 설치 시작을 보류합니다. 기존 0.6.5까지 사용 중인 PC에서는 새 배포 주소가 들어 있는 최신 통합 EXE를 한 번 직접 실행합니다. 포터블은 별도의 ZIP 배포 절차를 사용합니다.

같은 통합 EXE를 처음 실행하는 PC에서는 설치 마법사에서 색인 서비스 포함 여부를 선택할 수 있습니다. 서비스 포함이 기본값입니다. 기존 설치에서 통합 EXE를 실행하면 기존 설정과 색인 서비스 사용 여부를 유지하며 업데이트합니다.

## 배포 준비

- 소스 저장소는 `smshin86/sdir`입니다. `packaging/github-release/`의 워크플로는 `smshin86/sdir-releases`의 `.github/workflows/`에서 실행합니다. 배포 저장소의 `updater-signing` 환경에서 사용자를 필수 승인자로 지정하고 실행 브랜치를 `main`으로 제한합니다. 서명 작업은 빌드 기록의 소스 커밋이 소스 저장소의 `main` 이력에 있는지 확인합니다.
- SDIR 전용 Ed25519 키의 비공개 PEM을 환경 secret `SDIR_UPDATE_SIGNING_KEY`에 저장합니다. 공개 키의 원시 32바이트를 소문자 16진수로 인코딩해 배포 저장소와 승인 환경의 변수 `SDIR_UPDATE_PUBLIC_KEY`에 같은 값으로 설정합니다. `openssl pkey -pubout -outform DER`의 Ed25519 출력은 `302a300506032b6570032100` 뒤에 공개 키가 이어집니다. 기존 배포 앱이 이 키를 내장하므로 키를 바꿀 때는 별도의 키 전환 배포가 필요합니다.
- Inno Setup 6.7.4의 `ISCC.exe` 설치 폴더를 기존 설치 검증의 `compiler.json` 형식으로 지정합니다. MSVC x64 빌드 도구와 Rust를 준비합니다. 기존 서비스 업그레이드를 지원할 버전마다 확인된 `SDIRIndexService.exe`를 빌드 스크립트의 이전 바이너리 인수로 넘깁니다. 이전 앱 파일 목록은 `packaging/windows-installer/previous-inventories.json`에 유지하거나, 검증한 직전 배포본의 `.exe.build.json`을 `-PreviousAppReceipt`로 전달합니다. 파일 목록이 확인된 이전 설치만 덮어써서 복구할 수 있습니다.

## GitHub에서 빌드

배포 저장소 Actions에서 **Build Windows installer**를 실행합니다. 소스 커밋의 전체 SHA와 이전 색인 서비스의 검증된 SHA-256을 입력합니다. 0.6.7 빌드는 0.6.6과 0.6.5 색인 서비스의 해시를 사용합니다. 0.6.3의 해시는 소스에 고정되어 있습니다. GitHub의 Windows 러너에서 Rust 테스트와 Inno Setup 패키징이 실행됩니다. 설치 EXE, 빌드 기록, 포터블 ZIP은 실행의 `sdir-windows` 산출물에서 받습니다.

`stage_draft`를 선택하면 소스의 `main`에 합쳐진 커밋으로 빌드한 뒤 새 초안을 만들고 모바일 승인 작업을 요청합니다. 배포할 파일의 신규 설치와 업그레이드 검증을 마치려면 먼저 빌드 산출물을 받아 검사하고, 검증한 파일을 아래의 초안 절차로 올립니다. 같은 버전의 초안이 있으면 워크플로는 업로드를 중단합니다.

## 로컬 Windows 빌드

커밋한 릴리스 소스에서 로컬로 빌드할 때는 같은 공개 키를 `SDIR_UPDATE_PUBLIC_KEY`로 설정합니다. 아래 출력 위치는 예시입니다.

```powershell
.\scripts\build-windows-update.ps1 -OutputDirectory .\dist\update-0.6.7 `
  -CompilerMetadataPath E:\build-tools\compiler.json `
  -PreviousServiceExecutable E:\verified-0.6.6\SDIRIndexService.exe `
  -AdditionalPreviousServiceExecutable E:\verified-0.6.5\SDIRIndexService.exe
```

이 명령은 Windows 테스트를 실행하고 앱과 서비스, 포터블 ZIP, 통합 EXE를 준비합니다. 깨끗한 일반 사용자 Windows에서 통합 EXE 그대로 신규 설치와 업그레이드를 검사합니다. 앱 전용과 색인 서비스 동반 설치, 실행 중 작업, 설정 저장 실패, 관리자 인증 취소, 검색 연결과 색인 복원을 확인합니다. 검증 결과를 릴리스 노트에 남깁니다.

## 배포 초안과 모바일 승인

```powershell
.\scripts\stage-windows-update.ps1 -Installer .\dist\update-0.6.7\SDIR-windows-x64-setup-0.6.7.exe `
  -NotesFile .\release-notes.md -DraftOnly
```

검증을 마치면 `sdir-releases`의 **Approve Windows update** 워크플로를 버전, 설치 파일 SHA-256, 빌드 기록의 소스 커밋으로 실행합니다. 검증과 초안 제출을 한 번에 마쳤다면 `-Stage`로 초안 생성과 워크플로 실행을 함께 할 수 있습니다. GitHub 모바일의 Actions에서 실행 이름의 버전과 SHA-256을 대조하고 `updater-signing` 작업을 승인합니다. 승인 뒤 작업은 빌드 기록과 다운로드한 EXE의 해시를 확인하고 `latest.json`에 서명합니다. 초안에 EXE와 `.sha256`, `latest.json`, `latest.json.sig`를 갖추고 다시 확인한 뒤 최신 릴리스로 공개합니다. 실패한 실행의 초안은 유지됩니다.

## 설치 결과

업데이트 앱은 서명된 매니페스트의 버전과 Windows x64 형식, EXE 크기와 해시를 확인합니다. GitHub 릴리스 경로와 설치 파일 이름은 버전에서 결정합니다. Windows 앱과 색인 서비스의 교체 결과는 따로 처리합니다. 기존 서비스가 연결된 설치는 서비스도 확인하며, 서비스가 사용 중이거나 관리자 인증이 취소되면 앱 교체 여부와 서비스 미완료를 설치기가 표시합니다. 해당 상황에서는 공개 릴리스의 통합 EXE로 재설치할 수 있습니다. Windows Authenticode 서명은 매니페스트 검증과 별도의 배포 단계입니다.
