use kizamubeam_core::topwisdom::sanitize_out_filename;

#[test]
fn sanitize_strips_extension_and_junk() {
    assert_eq!(sanitize_out_filename("SMOKE.out"), "SMOKE");
    assert_eq!(sanitize_out_filename(" my job! "), "myjob");
    assert_eq!(sanitize_out_filename(""), "KIZAMU");
    assert_eq!(sanitize_out_filename("@@@"), "KIZAMU");
    assert_eq!(
        sanitize_out_filename("ABCDEFGHIJKLMNOPQRSTUVWXYZ0123"),
        "ABCDEFGHIJKLMNOPQRSTUVWX"
    );
}
