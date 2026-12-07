# Extension bridge contract (not yet enabled)

The fixed Native Messaging commands are `status`, `prepare`, `reload`, and `restore`, with a maximum 64 KiB JSON frame. The host currently refuses commands because the extension does not declare `nativeMessaging` and its business workflows have not been proven to share a global idle/admission gate. Add neither host registration nor manifest permission until that gate exists and every write path is covered.
