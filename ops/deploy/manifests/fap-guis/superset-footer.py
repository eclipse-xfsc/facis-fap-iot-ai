# SPDX-License-Identifier: Apache-2.0
# Wallet login through Keycloak (realm facis-wallet), the only login (42-fap-guis.sh): the roles come
# from the credential at every login. The former button for realm facis, which has passwords, is gone.
import hashlib
from superset.security import SupersetSecurityManager

OAUTH_PROVIDERS = [{
    "name": "facis-guard",
    "icon": "fa-id-card",
    "token_key": "access_token",
    "remote_app": {
        "client_id": os.environ["FACIS_GUARD_CLIENT_ID"],
        "client_secret": os.environ["FACIS_GUARD_CLIENT_SECRET"],
        "client_kwargs": {"scope": "openid email", "code_challenge_method": "S256"},
        "server_metadata_url": "${KC_URL}/realms/${WALLET_REALM}/.well-known/openid-configuration",
    },
}]

# One shared Trino connection: Superset cannot apply the person's row and column policy, so
# an analyst only reads published dashboards and their data. An operator gets the tables of its
# role that have no row rule (role made by 42-fap-guis.sh superset-roles).
FACIS_WALLET_ROLES = {"administrator": "Admin", "data_engineer": "Alpha", "data_scientist": "Alpha", "data_analyst": "Gamma",
                      "operator": "FACIS Operator"}


class FacisSecurityManager(SupersetSecurityManager):
    def get_oauth_user_info(self, provider, resp=None):
        if provider != "facis-guard":
            return {}
        claims = (resp or {}).get("userinfo") or {}   # ID token, checked against the realm's keys
        if not claims.get("holder_did"):
            return {}
        name = "wallet-" + hashlib.sha256(claims["holder_did"].encode()).hexdigest()[:40]
        return {"username": name, "first_name": "Wallet", "last_name": name[7:15],
                "email": name + "@wallet.invalid", "facis_wallet_roles": claims.get("roles") or []}

    def _oauth_calculate_user_roles(self, userinfo):
        names = {FACIS_WALLET_ROLES[r] for r in userinfo.get("facis_wallet_roles") or [] if r in FACIS_WALLET_ROLES}
        return [role for role in (self.find_role(n) for n in sorted(names)) if role]

    def auth_user_oauth(self, userinfo):
        roles = self._oauth_calculate_user_roles(userinfo)
        if not roles or not str(userinfo.get("username", "")).startswith("wallet-"):
            return None
        user = self.find_user(username=userinfo["username"])
        if user:
            user.roles = roles   # the credential decides at every login
        return super().auth_user_oauth(userinfo)


CUSTOM_SECURITY_MANAGER = FacisSecurityManager
