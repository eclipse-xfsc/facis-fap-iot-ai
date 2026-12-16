{{- /* SPDX-License-Identifier: Apache-2.0 */ -}}
{{- define "facis-platform-secrets.name" -}}
{{- $n := include "facis-platform-secrets.string" (list .Values.nameOverride "nameOverride") | default .Chart.Name | trunc 63 | trimSuffix "-" }}
{{- if not (regexMatch "^[A-Za-z0-9]([-A-Za-z0-9_.]*[A-Za-z0-9])?$" $n) }}{{ fail "nameOverride must be a label value (letters, digits, '-', '_', '.')" }}{{ end }}
{{- $n }}
{{- end }}

{{- define "facis-platform-secrets.labels" -}}
helm.sh/chart: {{ printf "%s-%s" .Chart.Name (.Chart.Version | replace "+" "_") | trunc 63 | trimSuffix "-" | quote }}
{{ include "facis-platform-secrets.ownLabels" . }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
{{- end }}

{{/* Labels of the Secrets the operator creates: not Helm's, so that Helm never
     takes over a Secret the operator owns. */}}
{{- define "facis-platform-secrets.ownLabels" -}}
app.kubernetes.io/name: {{ include "facis-platform-secrets.name" . | quote }}
app.kubernetes.io/instance: {{ .Release.Name | quote }}
{{- end }}

{{/* A string value, trimmed. Absent or null: empty. Anything that is not a
     string (a number, a boolean, a list) fails: YAML turns 0123 into 83 and
     yes into true, so such a value is refused rather than guessed.
     Call with (list VALUE "where"). */}}
{{- define "facis-platform-secrets.string" -}}
{{- $v := index . 0 }}
{{- $where := index . 1 }}
{{- if kindIs "string" $v }}{{ trim $v }}
{{- else if not (kindIs "invalid" $v) }}{{ fail (printf "%s must be a string, not %v: quote it in the values file" $where $v) }}
{{- end }}
{{- end }}

{{/* A boolean value: "true" or empty. Absent or null: the default. true,
     false and the strings "true"/"false" (any case) are accepted; anything
     else fails. Call with (list VALUE DEFAULT "where"). */}}
{{- define "facis-platform-secrets.bool" -}}
{{- $v := index . 0 }}
{{- $default := index . 1 }}
{{- $where := index . 2 }}
{{- if kindIs "invalid" $v }}{{ if $default }}true{{ end }}
{{- else if kindIs "bool" $v }}{{ if $v }}true{{ end }}
{{- else if and (kindIs "string" $v) (has (lower (trim $v)) (list "true" "false")) }}{{ if eq (lower (trim $v)) "true" }}true{{ end }}
{{- else }}{{ fail (printf "%s must be true or false, not %v" $where $v) }}
{{- end }}
{{- end }}

{{/* A map value. Absent or null: an empty map. Anything else fails.
     Call with (list VALUE "where"); use with fromJson. */}}
{{- define "facis-platform-secrets.map" -}}
{{- $v := index . 0 }}
{{- if kindIs "invalid" $v }}{}
{{- else if kindIs "map" $v }}{{ toJson $v }}
{{- else }}{{ fail (printf "%s must be a map, not %v" (index . 1) $v) }}
{{- end }}
{{- end }}

{{/* A Kubernetes object name (DNS subdomain) or a namespace name (DNS label).
     Call with (list NAME "subdomain"|"label" "where"). Prints the name. */}}
{{- define "facis-platform-secrets.k8sName" -}}
{{- $n := index . 0 }}
{{- $where := index . 2 }}
{{- if eq (index . 1) "label" }}
{{- if not (regexMatch "^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$" $n) }}{{ fail (printf "%s must be a namespace name (lowercase letters, digits and '-', at most 63)" $where) }}{{ end }}
{{- else }}
{{- if or (gt (len $n) 253) (not (regexMatch "^[a-z0-9]([-a-z0-9]*[a-z0-9])?(\\.[a-z0-9]([-a-z0-9]*[a-z0-9])?)*$" $n)) }}{{ fail (printf "%s must be a Kubernetes object name (lowercase letters, digits, '-' and '.', at most 253)" $where) }}{{ end }}
{{- end }}
{{- $n }}
{{- end }}

{{/* The entries of .Values.secrets, validated, as a JSON list of
     {name, namespace, remoteKey, type, enabled}. Both templates use it: the
     ExternalSecrets are rendered for the enabled ones, and the store allows the
     namespaces of all listed ones, so that an ExternalSecret kept after its
     entry was disabled (keepOnUninstall) can still read from it. */}}
{{- define "facis-platform-secrets.entries" -}}
{{- $secrets := .Values.secrets }}
{{- if kindIs "invalid" $secrets }}{{ $secrets = list }}{{ end }}
{{- if not (kindIs "slice" $secrets) }}{{ fail "secrets must be a list of {name, namespace, remoteKey}" }}{{ end }}
{{- $out := list }}
{{- $seen := dict }}
{{- range $i, $s := $secrets }}
{{- if not (kindIs "map" $s) }}{{ fail (printf "secrets[%d] must be a map {name, namespace, remoteKey}" $i) }}{{ end }}
{{- $name := include "facis-platform-secrets.string" (list $s.name (printf "secrets[%d].name" $i)) }}
{{- $where := printf "secrets[%d] (%s)" $i ($name | default "no name") }}
{{- $name = include "facis-platform-secrets.k8sName" (list $name "subdomain" (printf "%s: name" $where)) }}
{{- $ns := include "facis-platform-secrets.string" (list $s.namespace (printf "%s: namespace" $where)) }}
{{- $ns = include "facis-platform-secrets.k8sName" (list $ns "label" (printf "%s: namespace" $where)) }}
{{- $id := printf "%s/%s" $ns $name }}
{{- if hasKey $seen $id }}{{ fail (printf "%s: %s is listed twice" $where $id) }}{{ end }}
{{- $_ := set $seen $id true }}
{{- if include "facis-platform-secrets.bool" (list $s.enabled true (printf "%s: enabled" $where)) }}
{{- $key := include "facis-platform-secrets.string" (list $s.remoteKey (printf "%s: remoteKey" $where)) }}
{{- if not $key }}{{ fail (printf "%s: remoteKey is required (the store key holding its properties), or set enabled: false to keep creating this Secret by hand" $where) }}{{ end }}
{{- $type := include "facis-platform-secrets.string" (list $s.type (printf "%s: type" $where)) | default "Opaque" }}
{{- $out = append $out (dict "name" $name "namespace" $ns "remoteKey" $key "type" $type "enabled" true) }}
{{- else }}
{{- $out = append $out (dict "name" $name "namespace" $ns "enabled" false) }}
{{- end }}
{{- end }}
{{- toJson $out }}
{{- end }}

{{/* The store the ExternalSecrets read from, as JSON {kind, name}. */}}
{{- define "facis-platform-secrets.storeRef" -}}
{{- $ref := include "facis-platform-secrets.map" (list .Values.secretStoreRef "secretStoreRef") | fromJson }}
{{- $kind := include "facis-platform-secrets.string" (list $ref.kind "secretStoreRef.kind") | default "ClusterSecretStore" }}
{{- $name := include "facis-platform-secrets.string" (list $ref.name "secretStoreRef.name") }}
{{- $own := include "facis-platform-secrets.map" (list .Values.secretStore "secretStore") | fromJson }}
{{- if include "facis-platform-secrets.bool" (list $own.create false "secretStore.create") }}
{{- $ownName := include "facis-platform-secrets.string" (list $own.name "secretStore.name") }}
{{- if not $ownName }}{{ fail "secretStore.name is required when secretStore.create" }}{{ end }}
{{- if and $name (ne $name $ownName) }}
{{- fail (printf "secretStoreRef.name is %q but secretStore.create makes the store %q: leave secretStoreRef.name empty or use the same name" $name $ownName) }}
{{- end }}
{{- $kind = "ClusterSecretStore" }}
{{- $name = $ownName }}
{{- end }}
{{- if not (has $kind (list "SecretStore" "ClusterSecretStore")) }}
{{- fail (printf "secretStoreRef.kind must be SecretStore or ClusterSecretStore, not %q" $kind) }}
{{- end }}
{{- if $name }}{{ $name = include "facis-platform-secrets.k8sName" (list $name "subdomain" "secretStoreRef.name") }}{{ end }}
{{- toJson (dict "kind" $kind "name" $name) }}
{{- end }}

{{/* refreshInterval as a Go duration. Absent or null: 1h. 0: no periodic
     refresh (the store is still read when the Secret or the ExternalSecret
     changes). */}}
{{- define "facis-platform-secrets.refreshInterval" -}}
{{- $v := .Values.refreshInterval }}
{{- if kindIs "invalid" $v }}1h
{{- else if and (or (kindIs "float64" $v) (kindIs "int" $v) (kindIs "int64" $v)) (eq (toString $v) "0") }}0
{{- else if and (kindIs "string" $v) (regexMatch "^(0|([0-9]+(\\.[0-9]+)?(ns|us|µs|ms|s|m|h))+)$" (trim $v)) }}{{ trim $v }}
{{- else }}{{ fail (printf "refreshInterval must be a duration such as 1h, 30m or 0 (read once), not %v" $v) }}
{{- end }}
{{- end }}
