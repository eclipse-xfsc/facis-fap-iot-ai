{{- /* SPDX-License-Identifier: Apache-2.0 */ -}}
{{- define "facis-credential-admin.name" -}}
{{- default .Chart.Name .Values.nameOverride | trunc 63 | trimSuffix "-" }}
{{- end }}

{{- define "facis-credential-admin.fullname" -}}
{{- if .Values.fullnameOverride }}
{{- .Values.fullnameOverride | trunc 63 | trimSuffix "-" }}
{{- else }}
{{- $name := default .Chart.Name .Values.nameOverride }}
{{- if contains $name .Release.Name }}
{{- .Release.Name | trunc 63 | trimSuffix "-" }}
{{- else }}
{{- printf "%s-%s" .Release.Name $name | trunc 63 | trimSuffix "-" }}
{{- end }}
{{- end }}
{{- end }}

{{- define "facis-credential-admin.labels" -}}
helm.sh/chart: {{ include "facis-credential-admin.name" . }}-{{ .Chart.Version | replace "+" "_" }}
{{ include "facis-credential-admin.selectorLabels" . }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
{{- end }}

{{- define "facis-credential-admin.selectorLabels" -}}
app.kubernetes.io/name: {{ include "facis-credential-admin.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end }}

{{/* Public origin without a trailing slash; required, https unless dev. */}}
{{- define "facis-credential-admin.publicUrl" -}}
{{- $u := required "publicUrl is required (the app's public https address)" .Values.publicUrl | trimSuffix "/" }}
{{- if and (not .Values.dev) (not (hasPrefix "https://" $u)) }}
{{- fail "publicUrl must be https (set dev=true for a local http setup)" }}
{{- end }}
{{- $u }}
{{- end }}

{{- define "facis-credential-admin.secretName" -}}
{{- if .Values.existingSecret }}
{{- .Values.existingSecret }}
{{- else }}
{{- $_ := required "secrets.clientSecret is required (or existingSecret)" .Values.secrets.clientSecret }}
{{- $_ := required "secrets.issuerToken is required (or existingSecret)" .Values.secrets.issuerToken }}
{{- include "facis-credential-admin.fullname" . }}
{{- end }}
{{- end }}

{{- define "facis-credential-admin.image" -}}
{{- printf "%s:%s" .Values.image.repository (required "image.tag is required" .Values.image.tag) }}
{{- end }}
