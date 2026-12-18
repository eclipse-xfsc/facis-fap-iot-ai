{{- /* SPDX-License-Identifier: Apache-2.0 */ -}}
{{/*
Chart name.
*/}}
{{- define "facis-wstack-network-policies.name" -}}
{{- default .Chart.Name .Values.nameOverride | trunc 63 | trimSuffix "-" }}
{{- end }}

{{/*
Common labels.
*/}}
{{- define "facis-wstack-network-policies.labels" -}}
helm.sh/chart: {{ include "facis-wstack-network-policies.name" . }}-{{ .Chart.Version | replace "+" "_" }}
app.kubernetes.io/name: {{ include "facis-wstack-network-policies.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
{{- end }}

{{/*
A policy name, registered so that two rules can never render the same name
(kubectl apply would keep only the last one, silently).
Call with (dict "names" <shared dict> "name" "<name>").
*/}}
{{- define "facis-wstack-network-policies.policyName" -}}
{{- $name := .name | trunc 253 -}}
{{- if hasKey .names $name -}}
{{- fail (printf "two rules render the policy name %q: give the callers or entries distinct names and list each service once" $name) -}}
{{- end -}}
{{- $_ := set .names $name true -}}
{{- $name -}}
{{- end }}

{{/*
A service of .Values.services by its key; fails with the list of known keys.
Call with (dict "root" $ "name" "<key>" "where" "<what names it>").
*/}}
{{- define "facis-wstack-network-policies.service" -}}
{{- $svc := get .root.Values.services .name -}}
{{- if not $svc -}}
{{- fail (printf "%s names the service %q, which is not in .Values.services (known: %s)" .where .name (keys .root.Values.services | sortAlpha | join ", ")) -}}
{{- end -}}
{{- if not $svc.podLabels -}}
{{- fail (printf "services.%s.podLabels is empty: the policy would select every pod of the namespace" .name) -}}
{{- end -}}
{{- if not $svc.port -}}
{{- fail (printf "services.%s.port is required" .name) -}}
{{- end -}}
{{- toYaml $svc -}}
{{- end }}

{{/*
The ports a rule opens: the entry's own `ports` when set, else the service's.
Call with (dict "ports" <entry ports or nil> "service" <service> "where" "<what>").
*/}}
{{- define "facis-wstack-network-policies.ports" -}}
{{- $ports := .ports | default (list .service.port) -}}
{{- range $ports }}
{{- if not (regexMatch "^[1-9][0-9]{0,4}$" (toString .)) }}
{{- fail (printf "%s: port %v is not a port number" $.where .) }}
{{- end }}
{{- if or (lt (int .) 1) (gt (int .) 65535) }}
{{- fail (printf "%s: port %v is out of range" $.where .) }}
{{- end }}
- protocol: TCP
  port: {{ int . }}
{{- end }}
{{- end }}

{{/*
One source of a rule: address ranges and/or the named pods of a namespace.
A namespace always comes with pod labels: a whole namespace is too wide a
source.
Call with (dict "from" <from> "where" "<what it belongs to>" "inClusterOnly" bool).
*/}}
{{- define "facis-wstack-network-policies.from" -}}
{{- $from := .from | default dict -}}
{{- $blocks := $from.ipBlocks | default list -}}
{{- $ns := $from.namespace | default "" -}}
{{- $labels := $from.podLabels | default dict -}}
{{- if and .inClusterOnly $blocks -}}
{{- fail (printf "%s: ipBlocks is not accepted here, name a namespace and pod labels" .where) -}}
{{- end -}}
{{- if and (not $blocks) (not $ns) -}}
{{- fail (printf "%s: `from` is empty. Set from.ipBlocks (the caller runs in another cluster) or from.namespace with from.podLabels (it runs in this one), or disable it" .where) -}}
{{- end -}}
{{- if and $ns (not $labels) -}}
{{- fail (printf "%s: from.namespace needs from.podLabels (a whole namespace is too wide)" .where) -}}
{{- end -}}
{{- if and $labels (not $ns) -}}
{{- fail (printf "%s: from.podLabels needs from.namespace" .where) -}}
{{- end -}}
{{- range $blocks }}
{{- $cidr := toString . }}
{{- $octet := "(25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])" }}
{{- $v4 := regexMatch (printf "^(%s\\.){3}%s/([0-9]|[12][0-9]|3[0-2])$" $octet $octet) $cidr }}
{{- $v6 := and (regexMatch "^[0-9a-fA-F]{0,4}(:[0-9a-fA-F]{0,4}){2,7}/([0-9]|[1-9][0-9]|1[01][0-9]|12[0-8])$" $cidr) (not (regexMatch "(?i)^::ffff:" $cidr)) }}
{{- if not (or $v4 $v6) }}
{{- fail (printf "%s: ipBlocks entry %q is not an address range (a.b.c.d/n or an IPv6 prefix)" $.where $cidr) }}
{{- end }}
{{- $prefix := int (regexFind "[0-9]+$" $cidr) }}
{{- if or (and $v4 (lt $prefix 8)) (and $v6 (lt $prefix 32)) }}
{{- fail (printf "%s: ipBlocks entry %q is too wide (shorter than /8 for IPv4, /32 for IPv6): it would allow a large part of every address" $.where $cidr) }}
{{- end }}
- ipBlock:
    cidr: {{ . | quote }}
{{- end }}
{{- if $ns }}
- namespaceSelector:
    matchLabels:
      kubernetes.io/metadata.name: {{ $ns | quote }}
  podSelector:
    matchLabels:
      {{- toYaml $labels | nindent 6 }}
{{- end }}
{{- end }}
