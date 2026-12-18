{{- /* SPDX-License-Identifier: Apache-2.0 */ -}}
{{- define "logs.labels" -}}
app.kubernetes.io/name: facis-logs
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
helm.sh/chart: {{ .Chart.Name }}-{{ .Chart.Version }}
{{- end }}
{{- define "logs.selector" -}}
app.kubernetes.io/name: facis-logs
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end }}
{{- define "logs.container" -}}
allowPrivilegeEscalation: false
readOnlyRootFilesystem: true
capabilities: { drop: [ALL] }
{{- end }}
{{- define "logs.host" -}}
{{- $u := required "publicUrl is required" .Values.publicUrl -}}
{{- if not (hasPrefix "https://" $u) }}{{ fail "publicUrl must be https" }}{{ end -}}
{{- (urlParse $u).host -}}
{{- end }}
