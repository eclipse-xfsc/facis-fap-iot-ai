# SPDX-License-Identifier: Apache-2.0
# Namespace and OpenBao zone of PCM Cloud (23-pcm.sh), named after the tenant ${TENANT}.
# Rendered with the site's values.
targetNamespace:
  create: true
  name: ${TENANT}
  labels:
    xsfc.io/zone: ${TENANT}

openbao:
  storeMountPath: ${TENANT}/system
  storeSecretPrefix: ""
  resourceProvisioner:
    engineMountPrefix: ${TENANT}
    serviceAccount:
      create: true
      name: ${TENANT}-resource-provisioner
    tokenTTL: 15m
    tokenMaxTTL: 1h
    serviceToken:
      period: 0
      explicitMaxTTL: 0

clusterSecretStore:
  enabled: true
  name: ${TENANT}-openbao
  allowedNamespaces: []

secretStore:
  enabled: true
  name: openbao
