#!/bin/bash
# cdn-preload.sh — 对 OSS 上传产物批量提交 CDN 预热/刷新（提交阶段），轮询任务直到全部到达终态（monitor 阶段）。
#
# 不带参数是提交阶段：提交后把任务清单写入 CDN_PRELOAD_TASKS_FILE，不轮询。
# `cdn-preload.sh monitor` 是监控阶段：只读取任务清单，轮询并把计数快照写入 CDN_PRELOAD_RESULT_FILE。

set -euo pipefail

CDN_URLS_IN="${CDN_URLS_IN:-/tmp/cdn-urls-*.txt}"
POLL_INTERVAL="${POLL_INTERVAL:-10}"
CDN_PRELOAD_TASKS_FILE="${CDN_PRELOAD_TASKS_FILE:-cdn-preload-tasks.txt}"
CDN_PRELOAD_RESULT_FILE="${CDN_PRELOAD_RESULT_FILE:-cdn-preload-result.json}"
PRELOAD_MIN_BYTES="${PRELOAD_MIN_BYTES:-0}"
CDN_OPERATION="${CDN_OPERATION:-preload}"
CDN_PRELOAD_MAX_ATTEMPTS="${CDN_PRELOAD_MAX_ATTEMPTS:-3}"
CDN_PRELOAD_BATCH_SIZE="${CDN_PRELOAD_BATCH_SIZE:-1000}"
CDN_PRELOAD_RETRY_SLEEP="${CDN_PRELOAD_RETRY_SLEEP:-5}"
SIGNATURE_NONCE_USED_SENTINEL="__ZCODE_SIGNATURE_NONCE_USED__"
CDN_DOMAIN_RAW="${CDN_DOMAIN:-cdn-zcode.z.ai}"
CDN_PRELOAD_PROFILE_RAW="${CDN_PRELOAD_PROFILE:-${ALIYUN_CDN_PROFILE:-}}"
CDN_DOMAIN_TARGETS=()
CDN_PRELOAD_PROFILE_TARGETS=()
PHASE="${1:-submit}"

if ! [[ "$CDN_PRELOAD_MAX_ATTEMPTS" =~ ^[1-9][0-9]*$ ]]; then
  echo "Error: CDN_PRELOAD_MAX_ATTEMPTS must be a positive integer, got '$CDN_PRELOAD_MAX_ATTEMPTS'"
  exit 1
fi

if ! [[ "$CDN_PRELOAD_BATCH_SIZE" =~ ^[1-9][0-9]*$ ]]; then
  echo "Error: CDN_PRELOAD_BATCH_SIZE must be a positive integer, got '$CDN_PRELOAD_BATCH_SIZE'"
  exit 1
fi

if ! [[ "$CDN_PRELOAD_RETRY_SLEEP" =~ ^[0-9]+$ ]]; then
  echo "Error: CDN_PRELOAD_RETRY_SLEEP must be a non-negative integer, got '$CDN_PRELOAD_RETRY_SLEEP'"
  exit 1
fi

# Bug 原因：预热 job 过去在同一 job 内同步轮询，灰度发布必须等它结束，而轮询超时后又静默退出 0，
# 预热没完成也没有任何通知。现在提交与监控拆成两个 job：提交 job 结束即可发布，监控 job 异步轮询并通知。
case "$PHASE" in
  submit|monitor)
    ;;
  *)
    echo "Error: phase must be 'submit' or 'monitor', got '$PHASE'"
    exit 1
    ;;
esac

case "$CDN_OPERATION" in
  preload|refresh)
    ;;
  *)
    echo "Error: CDN_OPERATION must be 'preload' or 'refresh', got '$CDN_OPERATION'"
    exit 1
    ;;
esac

trim_csv_value() {
  echo "$1" | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//'
}

parse_csv_values() {
  local raw_value="$1"
  local value
  local -a raw_entries=()

  IFS=',' read -r -a raw_entries <<<"$raw_value"
  for raw_entry in "${raw_entries[@]+"${raw_entries[@]}"}"; do
    value="$(trim_csv_value "$raw_entry")"
    [[ -z "$value" ]] && continue
    printf '%s\n' "$value"
  done
}

while IFS= read -r value; do CDN_DOMAIN_TARGETS+=("$value"); done < <(parse_csv_values "$CDN_DOMAIN_RAW")
while IFS= read -r value; do CDN_PRELOAD_PROFILE_TARGETS+=("$value"); done < <(parse_csv_values "$CDN_PRELOAD_PROFILE_RAW")

if [[ ${#CDN_DOMAIN_TARGETS[@]} -eq 0 ]]; then
  echo "Error: CDN_DOMAIN must contain at least one domain" >&2
  exit 1
fi

if [[ ${#CDN_PRELOAD_PROFILE_TARGETS[@]} -ne 0 && ${#CDN_PRELOAD_PROFILE_TARGETS[@]} -ne 1 && ${#CDN_PRELOAD_PROFILE_TARGETS[@]} -ne ${#CDN_DOMAIN_TARGETS[@]} ]]; then
  echo "Error: CDN_PRELOAD_PROFILE must contain one value or match CDN_DOMAIN count (${#CDN_DOMAIN_TARGETS[@]}), got ${#CDN_PRELOAD_PROFILE_TARGETS[@]}" >&2
  exit 1
fi

target_preload_profile_at() {
  local index="$1"
  if [[ ${#CDN_PRELOAD_PROFILE_TARGETS[@]} -eq 0 ]]; then
    echo ""
  elif [[ ${#CDN_PRELOAD_PROFILE_TARGETS[@]} -eq 1 ]]; then
    echo "${CDN_PRELOAD_PROFILE_TARGETS[0]}"
  else
    echo "${CDN_PRELOAD_PROFILE_TARGETS[$index]}"
  fi
}

extract_url_host() {
  local url="$1"
  if [[ "$url" =~ ^https?://([^/:?#]+) ]]; then
    echo "${BASH_REMATCH[1]}"
    return 0
  fi

  return 1
}

resolve_cdn_target_index() {
  local url="$1"
  local host
  local target_index

  if ! host="$(extract_url_host "$url")"; then
    echo "Error: invalid CDN URL, cannot resolve host: $url" >&2
    exit 1
  fi

  for target_index in "${!CDN_DOMAIN_TARGETS[@]}"; do
    if [[ "$host" == "${CDN_DOMAIN_TARGETS[$target_index]}" ]]; then
      echo "$target_index"
      return 0
    fi
  done

  # Bugfix: upload 阶段已经按 CDN_DOMAIN 多账号上传，但 preload 之前统一使用默认 aliyun 账号。
  # 当配置了 per-domain profile 时，未知域名不能回退默认账号，否则会继续触发 “domain does not belong to you”。
  if [[ ${#CDN_PRELOAD_PROFILE_TARGETS[@]} -gt 0 ]]; then
    echo "Error: CDN URL host '$host' is not listed in CDN_DOMAIN; cannot choose preload profile for: $url" >&2
    exit 1
  fi

  echo "0"
}

build_aliyun_profile_args() {
  local target_index="$1"
  local profile

  profile="$(target_preload_profile_at "$target_index")"
  if [[ -n "$profile" ]]; then
    printf '%s\n' "--profile"
    printf '%s\n' "$profile"
  fi
}

run_aliyun_with_retry() {
  local label="$1"
  shift

  local attempt=1
  local stdout_file=""
  local stderr_file=""
  stdout_file="$(mktemp)"
  stderr_file="$(mktemp)"

  while true; do
    : >"$stdout_file"
    : >"$stderr_file"

    if "$@" >"$stdout_file" 2>"$stderr_file"; then
      cat "$stdout_file"
      rm -f "$stdout_file" "$stderr_file"
      return 0
    fi

    # Bugfix: CDN 预热/刷新提交遇到 EOF 后，阿里云可能已经消费了本次签名 nonce 并创建/接收了请求；
    # 再重放同一请求会返回 SignatureNonceUsed。此时无法拿到 taskId，但继续失败会误杀已触达服务端的任务。
    if [[ "$label" =~ ^aliyun\ cdn\ (PushObjectCache|RefreshObjectCaches)$ ]] && grep -q 'SignatureNonceUsed' "$stderr_file"; then
      echo "Warning: $label returned SignatureNonceUsed; treat CDN request as already submitted." >&2
      cat "$stderr_file" >&2
      echo "$SIGNATURE_NONCE_USED_SENTINEL"
      rm -f "$stdout_file" "$stderr_file"
      return 0
    fi

    # Bugfix: 阿里云 CDN API 偶发在传输层返回 EOF，之前受 set -e 影响会让整条发版预热链路直接失败。
    # 这里仅重试 CLI 调用本身；如果连续失败仍返回原始 stderr，避免吞掉鉴权、配额或参数错误。
    if (( attempt >= CDN_PRELOAD_MAX_ATTEMPTS )); then
      cat "$stderr_file" >&2
      rm -f "$stdout_file" "$stderr_file"
      return 1
    fi

    echo "Warning: retry $label after failed attempt ${attempt}/${CDN_PRELOAD_MAX_ATTEMPTS}" >&2
    cat "$stderr_file" >&2
    ((attempt+=1))
    sleep "$CDN_PRELOAD_RETRY_SLEEP"
  done
}
# 把若干字符串写成 JSON 数组。CDN URL 与任务 ID 不含控制字符，只需转义反斜杠和双引号。
json_string_array() {
  local out="[" first=1 value
  for value in "$@"; do
    value="${value//\\/\\\\}"
    value="${value//\"/\\\"}"
    [[ "$first" -eq 1 ]] || out+=","
    first=0
    out+="\"$value\""
  done
  echo "${out}]"
}



# 统计一个任务的 URL 行数。CR-01 根因：批量任务一个 ID 对应多行 URL，
# 计数必须按 URL 汇总，不能再用任务数组数量当结果口径。
count_task_urls() {
  local lines=0 url
  while IFS= read -r url; do
    [[ -z "$url" ]] && continue
    ((lines+=1))
  done
  echo "$lines"
}

# 任务清单每行：kind<TAB>target_index<TAB>task_id<TAB>url。
# kind=task 表示已拿到任务 ID；submit-failed 表示重试耗尽、没有提交；maybe-submitted 表示请求可能已受理但拿不到任务 ID。
write_preload_result() {
  local running=0 task_index
  for task_index in "${!TASK_IDS[@]}"; do
    running=$(( running + $(count_task_urls <<<"${TASK_URLS[task_index]}") ))
  done
  # 顺序：提交失败或状态未知、任务失败、查询失败、仍在处理中。
  local all=(${SUBMIT_PROBLEM_URLS[@]+"${SUBMIT_PROBLEM_URLS[@]}"} ${TASK_PROBLEM_URLS[@]+"${TASK_PROBLEM_URLS[@]}"} ${UNTRACKED_URLS[@]+"${UNTRACKED_URLS[@]}"} ${RUNNING_URLS[@]+"${RUNNING_URLS[@]}"})
  local shown=("${all[@]:0:10}")
  local problem_urls
  problem_urls="$(json_string_array ${shown[@]+"${shown[@]}"})"

  # 每个字段都是脚本自己计算的数值或受限字符串，直接拼 JSON，不依赖 jq。
  cat >"$CDN_PRELOAD_RESULT_FILE" <<JSON
{"operation":"$CDN_OPERATION","total":$(( COMPLETED_COUNT + running + ${#TASK_PROBLEM_URLS[@]} + ${#UNTRACKED_URLS[@]} + MAYBE_SUBMITTED_COUNT + FAILED_SUBMIT_COUNT )),"complete":$COMPLETED_COUNT,"failed":${#TASK_PROBLEM_URLS[@]},"unfinished":$running,"failedSubmits":$FAILED_SUBMIT_COUNT,"maybeSubmitted":$MAYBE_SUBMITTED_COUNT,"failedQueries":${#UNTRACKED_URLS[@]},"problemUrls":$problem_urls}
JSON
}

monitor_preload_tasks() {
  if [[ ! -f "$CDN_PRELOAD_TASKS_FILE" ]]; then
    echo "Error: No preload task manifest found at $CDN_PRELOAD_TASKS_FILE" >&2
    exit 1
  fi

  # 未完成的 URL 按类别分组保存，结果里只列出最多 10 条，方便人工补做预热。
  TASK_IDS=()
  TASK_TARGET_INDEXES=()
  TASK_URLS=()
  SUBMIT_PROBLEM_URLS=()
  TASK_PROBLEM_URLS=()
  UNTRACKED_URLS=()
  RUNNING_URLS=()
  COMPLETED_COUNT=0
  FAILED_TASK_COUNT=0
  FAILED_MONITOR_COUNT=0
  FAILED_SUBMIT_COUNT=0
  MAYBE_SUBMITTED_COUNT=0

  # 批量任务的多个 URL 共享一个任务 ID：轮询按任务去重，失败时按 URL 定位。
  # Bugfix：任务 ID 只保证在一个 aliyun 账号内唯一。过去只按 task_id 去重，两个账号返回同一 ID 时，
  # 第二个账号的 URL 会并进第一个账号的任务、只用第一个 profile 查询，结果可能误报完成。
  # 去重键改为 (target_index, task_id)，每个账号的任务各自用自己的 profile 查询。
  local kind target_index task_id url existing i
  while IFS=$'\t' read -r kind target_index task_id url || [[ -n "$kind" ]]; do
    [[ -z "$kind" ]] && continue
    case "$kind" in
      task)
        existing=-1
        for i in "${!TASK_IDS[@]}"; do
          if [[ "${TASK_IDS[i]}" == "$task_id" && "${TASK_TARGET_INDEXES[i]}" == "$target_index" ]]; then
            existing=$i
            break
          fi
        done
        if (( existing >= 0 )); then
          TASK_URLS[existing]+=$'\n'"$url"
        else
          TASK_IDS+=("$task_id")
          TASK_TARGET_INDEXES+=("$target_index")
          TASK_URLS+=("$url")
        fi
        ;;
      submit-failed)
        SUBMIT_PROBLEM_URLS+=("$url")
        ((FAILED_SUBMIT_COUNT+=1))
        ;;
      maybe-submitted)
        SUBMIT_PROBLEM_URLS+=("$url")
        ((MAYBE_SUBMITTED_COUNT+=1))
        ;;
      *)
        echo "Error: unknown preload manifest record '$kind'" >&2
        exit 1
        ;;
    esac
  done <"$CDN_PRELOAD_TASKS_FILE"

  # 结果文件是通知卡片的唯一数据源：每轮整体重写，job 被 timeout/取消终止时 after_script 仍能读到最新快照。
  write_preload_result
  if [[ ${#TASK_IDS[@]} -eq 0 ]]; then
    echo "No monitored ${CDN_OPERATION} tasks in $CDN_PRELOAD_TASKS_FILE."
    return 0
  fi

  echo "------------------------------------------"
  echo "==> Monitoring ${#TASK_IDS[@]} tasks..."
  local still_ids still_indexes still_urls target_profile aliyun_profile_arg tid res status process
  while [[ ${#TASK_IDS[@]} -gt 0 ]]; do
    still_ids=()
    still_indexes=()
    still_urls=()
    RUNNING_URLS=()
    for i in "${!TASK_IDS[@]}"; do
      tid="${TASK_IDS[i]}"
      target_profile="$(target_preload_profile_at "${TASK_TARGET_INDEXES[i]}")"
      aliyun_profile_args=()
      while IFS= read -r aliyun_profile_arg; do
        aliyun_profile_args+=("$aliyun_profile_arg")
      done < <(build_aliyun_profile_args "${TASK_TARGET_INDEXES[i]}")

      # Bugfix: 查询任务状态必须沿用提交预热时的 profile region，避免查询阶段覆盖 endpoint。
      if [[ -n "$target_profile" ]]; then
        echo "+ aliyun cdn DescribeRefreshTaskById --profile \"$target_profile\" --TaskId \"$tid\""
      else
        echo "+ aliyun cdn DescribeRefreshTaskById --TaskId \"$tid\""
      fi

      if ! res="$(
        run_aliyun_with_retry "aliyun cdn DescribeRefreshTaskById" \
          aliyun cdn DescribeRefreshTaskById \
          ${aliyun_profile_args[@]+"${aliyun_profile_args[@]}"} \
          --TaskId "$tid"
      )"; then
        echo "Warning: failed to query CDN ${CDN_OPERATION} task after ${CDN_PRELOAD_MAX_ATTEMPTS} attempt(s), continue: $tid" >&2
        ((FAILED_MONITOR_COUNT+=1))
        while IFS= read -r url; do
          [[ -z "$url" ]] && continue
          UNTRACKED_URLS+=("$url")
        done <<<"${TASK_URLS[i]}"
        continue
      fi
      # 批量任务一次查询返回多行 Tasks（每个 URL 一行），聚合全部状态：全部 Complete 才算完成。
      status="$(echo "$res" | jq -r '[.Tasks[]?.Status] | if length == 0 then "Unknown" else (unique | join(",")) end')"
      process="$(echo "$res" | jq -r '.Tasks[0].Process // "0%"')"

      if [[ "$status" == "Complete" ]]; then
        echo "Result: Task $tid finished (100%)."
        ((COMPLETED_COUNT += $(count_task_urls <<<"${TASK_URLS[i]}")))
      elif [[ "$status" == *"Failed"* ]]; then
        echo "Warning: Task $tid FAILED; CDN ${CDN_OPERATION} is best-effort, continue release flow." >&2
        ((FAILED_TASK_COUNT+=1))
        # 阿里云只对任务行给状态，定位不到具体 URL；整批 URL 都记为失败，由人工按清单补做。
        while IFS= read -r url; do
          [[ -z "$url" ]] && continue
          TASK_PROBLEM_URLS+=("$url")
        done <<<"${TASK_URLS[i]}"
      else
        echo "Result: Task $tid is $status ($process)."
        still_ids+=("$tid")
        still_indexes+=("${TASK_TARGET_INDEXES[i]}")
        still_urls+=("${TASK_URLS[i]}")
        while IFS= read -r url; do
          [[ -z "$url" ]] && continue
          RUNNING_URLS+=("$url")
        done <<<"${TASK_URLS[i]}"
      fi
    done

    TASK_IDS=("${still_ids[@]+"${still_ids[@]}"}")
    TASK_TARGET_INDEXES=("${still_indexes[@]+"${still_indexes[@]}"}")
    TASK_URLS=("${still_urls[@]+"${still_urls[@]}"}")
    write_preload_result
    [[ ${#TASK_IDS[@]} -gt 0 ]] && sleep "$POLL_INTERVAL"
  done

  echo "------------------------------------------"
  if [[ "$FAILED_SUBMIT_COUNT" -gt 0 || "$MAYBE_SUBMITTED_COUNT" -gt 0 || "$FAILED_MONITOR_COUNT" -gt 0 || "$FAILED_TASK_COUNT" -gt 0 ]]; then
    echo "CDN ${CDN_OPERATION} finished best-effort: failed_submits=${FAILED_SUBMIT_COUNT}, failed_queries=${FAILED_MONITOR_COUNT}, failed_tasks=${FAILED_TASK_COUNT}, unfinished_tasks=0. Continue release flow."
  else
    echo "SUCCESS: All CDN tasks are Complete."
  fi
}

if [[ "$PHASE" == "monitor" ]]; then
  monitor_preload_tasks
  exit 0
fi
if [[ ! -f "$CDN_URLS_IN" ]]; then
  files=($CDN_URLS_IN)
  if [[ ${#files[@]} -gt 0 && -f "${files[0]}" ]]; then
    CDN_URL_FILES=("${files[@]}")
    echo "Found ${#CDN_URL_FILES[@]} CDN URL file(s):"
    printf '  - %s\n' "${CDN_URL_FILES[@]}"
  else
    echo "Error: No CDN URL files found (tried: $CDN_URLS_IN)"
    echo "Available files:"
    ls -la cdn-urls*.txt 2>/dev/null || echo "  No cdn-urls*.txt files found"
    exit 1
  fi
else
  CDN_URL_FILES=("$CDN_URLS_IN")
fi

echo "==> Collecting and deduplicating CDN URLs..."
ALL_URL_RECORDS=()

for url_file in "${CDN_URL_FILES[@]}"; do
  echo "Processing URLs from: $url_file"
  while IFS= read -r url_record || [[ -n "$url_record" ]]; do
    [[ -z "$url_record" ]] && continue
    ALL_URL_RECORDS+=("$url_record")
  done < "$url_file"
done

UNIQUE_URL_RECORDS=()
while IFS= read -r url_record; do
  [[ -z "$url_record" ]] && continue
  UNIQUE_URL_RECORDS+=("$url_record")
done < <(
  printf '%s\n' "${ALL_URL_RECORDS[@]}" \
    | awk -F '\t' '
        {
          url = $1
          size = $2
          if (url == "") {
            next
          }

          if (!(url in record_by_url) || (size_by_url[url] !~ /^[0-9]+$/ && size ~ /^[0-9]+$/)) {
            record_by_url[url] = $0
            size_by_url[url] = size
          }
        }

        END {
          for (url in record_by_url) {
            print record_by_url[url]
          }
        }
      ' \
    | sort
)
echo "Total URL records: ${#ALL_URL_RECORDS[@]}, Unique URLs: ${#UNIQUE_URL_RECORDS[@]}"

if [[ ${#UNIQUE_URL_RECORDS[@]} -eq 0 ]]; then
  echo "Error: No URLs found to ${CDN_OPERATION}"
  exit 1
fi

if ! [[ "$PRELOAD_MIN_BYTES" =~ ^[0-9]+$ ]]; then
  echo "Error: PRELOAD_MIN_BYTES must be a non-negative integer, got '$PRELOAD_MIN_BYTES'"
  exit 1
fi

if [[ "$PRELOAD_MIN_BYTES" == "0" ]]; then
  echo "==> Collecting URLs with valid recorded size; no minimum file size threshold is applied..."
else
  echo "==> Filtering URLs by size (recorded file size >= ${PRELOAD_MIN_BYTES} bytes)..."
fi
FILTERED_URLS=()
SKIPPED_URLS=0

parse_preload_record() {
  local url_record="$1"

  PRELOAD_URL=""
  PRELOAD_FILE_SIZE=""
  IFS=$'\t' read -r PRELOAD_URL PRELOAD_FILE_SIZE _ <<< "$url_record"
}

for url_record in "${UNIQUE_URL_RECORDS[@]}"; do
  parse_preload_record "$url_record"

  # Bugfix: 文件真实大小已经在 upload 阶段确定，preload 只消费这份显式映射。
  # 之前缺失 size 时回退到 CDN HEAD，会把“旧格式/异常记录”误当成可预热对象，导致筛选结果和上传清单不一致；
  # 这里统一要求显式 size，缺失就跳过，保证预热行为可预测且与 upload 输出严格一致。
  if ! [[ "$PRELOAD_FILE_SIZE" =~ ^[0-9]+$ ]]; then
    echo "- skip preload (missing/invalid recorded size): $PRELOAD_URL"
    ((SKIPPED_URLS+=1))
    continue
  fi

  # Bugfix: CI 预热默认必须覆盖 upload 清单里的所有有效文件。之前默认 2MB 阈值会跳过小文件，
  # 导致发布后小体积对象仍可能首次访问回源；阈值只保留给人工调试时显式配置。
  if (( PRELOAD_FILE_SIZE < PRELOAD_MIN_BYTES )); then
    echo "- skip preload (${PRELOAD_FILE_SIZE} bytes < ${PRELOAD_MIN_BYTES}): $PRELOAD_URL"
    ((SKIPPED_URLS+=1))
    continue
  fi

  FILTERED_URLS+=("$PRELOAD_URL")
done

echo "Filtered URLs: ${#FILTERED_URLS[@]}, Skipped URLs: ${SKIPPED_URLS}"

if [[ ${#FILTERED_URLS[@]} -eq 0 ]]; then
  echo "No URLs matched ${CDN_OPERATION} criteria. Skip CDN ${CDN_OPERATION}."
  : >"$CDN_PRELOAD_TASKS_FILE"
  exit 0
fi

if [[ "$CDN_OPERATION" == "refresh" ]]; then
  echo "==> Submitting RefreshObjectCaches tasks..."
else
  echo "==> Submitting PushObjectCache tasks..."
fi
TASK_ROWS=()
SUBMITTED_COUNT=0
MAYBE_SUBMITTED_COUNT=0
FAILED_SUBMIT_COUNT=0

# 阿里云 PushObjectCache / RefreshObjectCaches 的 ObjectPath 支持换行分隔多个 URL；
# 同一 profile（域名账号）的 URL 合并成批，一次提交返回一个任务 ID，提交与后续轮询的
# API 调用次数都从 URL 数降到批次数。CDN_PRELOAD_BATCH_SIZE 是每批 URL 数上限。
# 入参：target_index，其后是本批 URL 列表。
submit_preload_task() {
  local target_index="$1"
  shift
  local batch_urls=("$@")
  local command_name extra_args
  if [[ "$CDN_OPERATION" == "refresh" ]]; then
    command_name="RefreshObjectCaches"
    extra_args=(--ObjectType File)
  else
    command_name="PushObjectCache"
    extra_args=(--L2Preload true)
  fi
  local object_path
  object_path="$(printf '%s\n' ${batch_urls[@]+"${batch_urls[@]}"})"
  local target_profile aliyun_profile_arg
  target_profile="$(target_preload_profile_at "$target_index")"
  aliyun_profile_args=()
  while IFS= read -r aliyun_profile_arg; do
    aliyun_profile_args+=("$aliyun_profile_arg")
  done < <(build_aliyun_profile_args "$target_index")
  # 命令回显压缩成条数摘要，避免整批 URL 打满日志。
  if [[ -n "$target_profile" ]]; then
    echo "+ aliyun cdn $command_name --profile \"$target_profile\" --ObjectPath <${#batch_urls[@]} url(s), first: ${batch_urls[0]}>"
  else
    echo "+ aliyun cdn $command_name --ObjectPath <${#batch_urls[@]} url(s), first: ${batch_urls[0]}>"
  fi
  # Bugfix: aliyun profile 已承载账号与 endpoint 配置；脚本硬传 region 或 Area 会覆盖
  # profile/域名自身的调度语义，多账号 CDN 迁移时可能把预热/刷新请求打到错误控制面。
  local cdn_res tid url
  if ! cdn_res="$(
    run_aliyun_with_retry "aliyun cdn $command_name" \
      aliyun cdn "$command_name" \
      ${aliyun_profile_args[@]+"${aliyun_profile_args[@]}"} \
      --ObjectPath "$object_path" \
      ${extra_args[@]+"${extra_args[@]}"}
  )"; then
    if (( ${#batch_urls[@]} > 1 )); then
      # 整批被拒时无法定位单个 URL；降级为逐条提交，保住单条维度的 best-effort 记录。
      echo "Warning: batch $command_name failed after ${CDN_PRELOAD_MAX_ATTEMPTS} attempt(s); retrying one by one" >&2
      for url in "${batch_urls[@]}"; do
        submit_preload_task "$target_index" "$url"
      done
      return 0
    fi
    # Bugfix: CDN 预热只是发布加速步骤，不应因为阿里云临时错误阻塞后续 publish/release。
    # 提交重试耗尽后记录并跳过当前 URL，保留输入/配置错误仍在前面硬失败。
    echo "Warning: failed to submit CDN ${CDN_OPERATION} after ${CDN_PRELOAD_MAX_ATTEMPTS} attempt(s), continue: ${batch_urls[0]}" >&2
    TASK_ROWS+=("submit-failed"$'\t'"${target_index}"$'\t'"-"$'\t'"${batch_urls[0]}")
    ((FAILED_SUBMIT_COUNT+=1))
    return 0
  fi
  if [[ "$cdn_res" == "$SIGNATURE_NONCE_USED_SENTINEL" ]]; then
    for url in "${batch_urls[@]}"; do
      TASK_ROWS+=("maybe-submitted"$'\t'"${target_index}"$'\t'"-"$'\t'"${url}")
    done
    ((MAYBE_SUBMITTED_COUNT+=${#batch_urls[@]}))
    return 0
  fi
  if [[ "$CDN_OPERATION" == "refresh" ]]; then
    tid="$(echo "$cdn_res" | jq -r '.RefreshTaskId // .RefreshTaskID // .TaskId // empty')"
  else
    tid="$(echo "$cdn_res" | jq -r '.PushTaskId // .PushTaskID // .TaskId // empty')"
  fi
  # 请求成功但没返回任务 ID 时无法轮询，按“可能已提交”记录，避免这些 URL 从监控里消失。
  if [[ -n "$tid" ]]; then
    for url in "${batch_urls[@]}"; do
      TASK_ROWS+=("task"$'\t'"${target_index}"$'\t'"${tid}"$'\t'"${url}")
    done
    ((SUBMITTED_COUNT+=1))
  else
    for url in "${batch_urls[@]}"; do
      TASK_ROWS+=("maybe-submitted"$'\t'"${target_index}"$'\t'"-"$'\t'"${url}")
    done
    ((MAYBE_SUBMITTED_COUNT+=${#batch_urls[@]}))
  fi
}

# 按 profile（域名账号）分组：一批只能打到一个账号；组内按 CDN_PRELOAD_BATCH_SIZE 分批。
for group_index in "${!CDN_DOMAIN_TARGETS[@]}"; do
  group_urls=()
  for url in "${FILTERED_URLS[@]}"; do
    if [[ "$(resolve_cdn_target_index "$url")" == "$group_index" ]]; then
      group_urls+=("$url")
    fi
  done
  total=${#group_urls[@]}
  for ((batch_start = 0; batch_start < total; batch_start += CDN_PRELOAD_BATCH_SIZE)); do
    submit_preload_task "$group_index" ${group_urls[@]:$batch_start:CDN_PRELOAD_BATCH_SIZE}
  done
  unset group_urls
done

printf '%s\n' ${TASK_ROWS[@]+"${TASK_ROWS[@]}"} >"$CDN_PRELOAD_TASKS_FILE"
echo "Manifest ${CDN_PRELOAD_TASKS_FILE}: submitted=${SUBMITTED_COUNT}, maybe_submitted=${MAYBE_SUBMITTED_COUNT}, failed_submits=${FAILED_SUBMIT_COUNT}"
if [[ "$SUBMITTED_COUNT" -eq 0 && "$MAYBE_SUBMITTED_COUNT" -gt 0 ]]; then
  echo "No task IDs returned; ${MAYBE_SUBMITTED_COUNT} CDN ${CDN_OPERATION} request(s) may already be submitted."
elif [[ "$SUBMITTED_COUNT" -eq 0 && "$FAILED_SUBMIT_COUNT" -gt 0 ]]; then
  echo "No tasks submitted. CDN ${CDN_OPERATION} is best-effort; continue release flow. failed_submits=${FAILED_SUBMIT_COUNT}"
fi
echo "CDN ${CDN_OPERATION} is monitored asynchronously by release:preload:cdn:monitor."
